// ============================================================================
// Cartridge mappers
//
// Base class `Mapper` is NROM (mapper 0) and carries everything shared:
// PRG ROM / PRG RAM, CHR ROM-or-RAM, mirroring and the savestate helpers.
// Bank switching is table driven: `prgMap` holds the byte offset into prgRom
// of each 8 KB slot ($8000/$A000/$C000/$E000) and `chrMap` the byte offset into
// `chrData` of each 1 KB slot ($0000..$1C00).  Subclasses only implement their
// registers and call `updateBanks()` after a register write / state load, which
// refills the tables through setPrg8/16/32 and setChr1/4/8 (these wrap bank
// numbers with a modulo, so non-power-of-two ROM sizes work).
//
// Mirroring values: 0=horizontal 1=vertical 2=single-screen lower
// 3=single-screen upper 4=four-screen.
// ============================================================================

// Savestate arrays (used by mappers.js, ppu.js and nes.js). saveState() returns
// plain arrays (JSON, files, localStorage). NES.saveSnapshot() sets
// STATE_SNAPSHOT.raw for the duration of one saveState() call: the same state
// then carries typed-array copies (no per-element conversion), which is what
// makes frequent rewind snapshots cheap. loadState() accepts both forms.
var STATE_SNAPSHOT = { raw: false };
function stateArray(a) { return STATE_SNAPSHOT.raw ? a.slice() : Array.from(a); }
function isStateArray(a) { return Array.isArray(a) || ArrayBuffer.isView(a); }

class Mapper {
    constructor(nes) {
        this.nes = nes;
        this.id = 0;
        this.prgRom = null;
        this.chrRom = null;          // null when the cartridge has CHR RAM
        this.prgRam = new Uint8Array(8192);   // $6000-$7FFF, one stable array
        this.chrRam = new Uint8Array(8192);
        this.chrData = this.chrRam;  // array the CHR slots point into
        this.chrWritable = true;
        this.mirroring = 0;
        this.fourScreen = false;
        this.battery = false;
        this.prgRamSize = -1;        // NES 2.0 header: volatile / battery PRG RAM in bytes, -1 = unknown
        this.prgNvramSize = -1;

        this.prgRamEnabled = true;  // false: no RAM chip, or disabled by a register
        this.prgRamWritable = true;

        this.prgBanks8 = 1;
        this.chrBanks1 = 8;
        this.prgBanks16 = 1;
        this.prgBanks32 = 1;
        this.chrBanks8 = 1;
        this.prgMap = new Int32Array(4);
        this.chrMap = new Int32Array(8);
    }

    // fourScreen (optional 4th argument): iNES flags6 bit 3.
    load(prgRom, chrRom, mirroring, fourScreen) {
        this.prgRom = Mapper.pad(prgRom, 8192);
        if (chrRom && chrRom.length > 0) {
            this.chrRom = Mapper.pad(chrRom, 1024);
            this.chrData = this.chrRom;
            this.chrWritable = false;
        } else {
            this.chrRom = null;
            this.chrData = this.chrRam;
            this.chrWritable = true;
        }
        this.prgBanks8 = this.prgRom.length >> 13;
        this.chrBanks1 = this.chrData.length >> 10;
        this.prgBanks16 = Math.max(1, this.prgBanks8 >> 1);
        this.prgBanks32 = Math.max(1, this.prgBanks8 >> 2);
        this.chrBanks8 = Math.max(1, this.chrBanks1 >> 3);
        this.fourScreen = !!fourScreen;
        this.mirroring = this.fourScreen ? 4 : mirroring;
        this.prgRamEnabled = true;
        this.prgRamWritable = true;
        this.reset();
        this.updateBanks();
    }

    // Pad to a multiple of `unit` (and at least one unit) so bank tables never
    // index outside the array.
    static pad(arr, unit) {
        const n = Math.max(1, Math.ceil(arr.length / unit)) * unit;
        if (n === arr.length) return arr;
        const out = new Uint8Array(n);
        out.set(arr);
        return out;
    }

    // Smallest all-ones mask covering `count` banks (count 6 -> 7).
    static bankMask(count) {
        let m = 1;
        while (m < count) m <<= 1;
        return m - 1;
    }

    // Memory a battery keeps alive (front end: battery saves).  Normally the
    // 8 KB at $6000; boards with more battery RAM (MMC5) return all of it.
    get batteryRam() { return this.prgRam; }

    // ---- hooks for subclasses ----
    reset() {}                       // power-on register values
    updateBanks() {                    // NROM: 16 KB mirrored or 32 KB
        this.setPrg32(0);
        this.setChr8(0);
    }
    saveRegs() { return {}; }
    loadRegs(r) {}

    // ---- bank table helpers (bank numbers wrap with modulo) ----
    setPrg8(slot, bank) { this.prgMap[slot] = (bank % this.prgBanks8) << 13; }
    setPrg16(half, bank) { this.setPrg8(half * 2, bank * 2); this.setPrg8(half * 2 + 1, bank * 2 + 1); }
    setPrg32(bank) { for (let i = 0; i < 4; i++) this.setPrg8(i, bank * 4 + i); }
    setChr1(slot, bank) { this.chrMap[slot] = (bank % this.chrBanks1) << 10; }
    setChr4(half, bank) { for (let i = 0; i < 4; i++) this.setChr1(half * 4 + i, bank * 4 + i); }
    setChr8(bank) { for (let i = 0; i < 8; i++) this.setChr1(i, bank * 8 + i); }

    // ---- CPU / PPU bus ----
    cpuRead(addr) {
        if (addr >= 0x8000) {
            return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
        }
        if (addr >= 0x6000 && this.prgRamEnabled) {
            return this.prgRam[addr - 0x6000];
        }
        return 0;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x8000) {
            this.writeRegister(addr, val);
        } else if (addr >= 0x6000) {
            if (this.prgRamEnabled && this.prgRamWritable) this.prgRam[addr - 0x6000] = val;
            this.writeLow(addr, val);
        }
    }

    writeRegister(addr, val) {}        // $8000-$FFFF
    writeLow(addr, val) {}             // $6000-$7FFF (after the RAM write)

    ppuRead(addr) {
        addr &= 0x1FFF;
        return this.chrData[this.chrMap[addr >> 10] + (addr & 0x3FF)];
    }

    ppuWrite(addr, val) {
        if (this.chrWritable) {
            addr &= 0x1FFF;
            this.chrData[this.chrMap[addr >> 10] + (addr & 0x3FF)] = val;
        }
    }

    // ---- savestate ----
    saveBase() {
        return {
            mapper: this.id,
            prgRam: stateArray(this.prgRam),
            chrRam: this.chrWritable ? stateArray(this.chrRam) : null,
            mirroring: this.mirroring
        };
    }

    // Returns false (and changes nothing) if the state is not ours.
    loadBase(s) {
        if (!s || s.mapper !== this.id || !isStateArray(s.prgRam) || s.prgRam.length !== this.prgRam.length) return false;
        if (s.chrRam !== null && s.chrRam !== undefined &&
            (!isStateArray(s.chrRam) || s.chrRam.length !== this.chrRam.length)) return false;
        this.prgRam.set(s.prgRam);
        if (s.chrRam && this.chrWritable) this.chrRam.set(s.chrRam);
        const m = s.mirroring | 0;
        this.mirroring = (m >= 0 && m <= 4) ? m : this.mirroring;
        return true;
    }

    saveState() {
        const s = this.saveBase();
        s.regs = this.saveRegs();
        return s;
    }

    loadState(s) {
        if (!this.prgRom || !this.loadBase(s)) return false;
        this.loadRegs(s.regs || {});
        this.updateBanks();
        return true;
    }
}

// ============================================================================
// Mapper 1 (MMC1) - Zelda, Zelda II, Metroid, Final Fantasy, ...
// ============================================================================
class Mapper1 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 1;
        this.shiftRegister = 0x10;
        this.shiftCount = 0;
        this.control = 0x0C;
        this.chrBank0 = 0;
        this.chrBank1 = 0;
        this.prgBank = 0;
        this.lastWriteCycle = -2;
    }

    reset() {
        this.shiftRegister = 0x10;
        this.shiftCount = 0;
        this.control = 0x0C;
        this.chrBank0 = 0;
        this.chrBank1 = 0;
        this.prgBank = 0;
        this.lastWriteCycle = -2;
    }

    updateBanks() {
        const c = this.control;
        const mode = (c >> 2) & 3;
        const p = this.prgBank & 0x0F;
        if (mode <= 1) {
            this.setPrg32(p >> 1);
        } else if (mode === 2) {
            this.setPrg16(0, 0);
            this.setPrg16(1, p);
        } else {
            this.setPrg16(0, p);
            this.setPrg16(1, this.prgBanks16 - 1);
        }
        if (c & 0x10) {
            this.setChr4(0, this.chrBank0);
            this.setChr4(1, this.chrBank1);
        } else {
            this.setChr8(this.chrBank0 >> 1);
        }
        // PRG-RAM chip enable: bit 4 of the PRG register (0 = enabled)
        this.prgRamEnabled = (this.prgBank & 0x10) === 0;
    }

    writeRegister(addr, val) {
        // The chip ignores a write on the cycle right after another write
        // (read-modify-write instructions). Only effective if the CPU reports
        // cycles at sub-instruction granularity.
        const cpu = this.nes && this.nes.cpu;
        if (cpu) {
            const now = cpu.cycles;
            const last = this.lastWriteCycle;
            this.lastWriteCycle = now;
            if (now - last === 1) return;
        }
        if (val & 0x80) {
            this.shiftRegister = 0x10;
            this.shiftCount = 0;
            this.control |= 0x0C;
            this.updateBanks();
            return;
        }
        this.shiftRegister = ((val & 1) << 4) | (this.shiftRegister >> 1);
        if (++this.shiftCount < 5) return;

        const value = this.shiftRegister & 0x1F;
        switch ((addr >> 13) & 3) {
            case 0:
                this.control = value;
                this.mirroring = [2, 3, 1, 0][value & 3];
                break;
            case 1: this.chrBank0 = value; break;
            case 2: this.chrBank1 = value; break;
            case 3: this.prgBank = value; break;
        }
        this.shiftRegister = 0x10;
        this.shiftCount = 0;
        this.updateBanks();
    }

    saveRegs() {
        return {
            shiftRegister: this.shiftRegister, shiftCount: this.shiftCount,
            control: this.control, chrBank0: this.chrBank0, chrBank1: this.chrBank1,
            prgBank: this.prgBank
        };
    }

    loadRegs(r) {
        this.shiftRegister = (r.shiftRegister & 0x1F) | 0;
        this.shiftCount = (r.shiftCount | 0) % 5;
        this.control = r.control & 0x1F;
        this.chrBank0 = r.chrBank0 & 0x1F;
        this.chrBank1 = r.chrBank1 & 0x1F;
        this.prgBank = r.prgBank & 0x1F;
        this.lastWriteCycle = -2;
    }
}

// ============================================================================
// Mapper 2 (UxROM) - Duck Tales, Mega Man, Castlevania, ...
// ============================================================================
class Mapper2 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 2;
        this.prgBank = 0;
    }

    reset() { this.prgBank = 0; }

    updateBanks() {
        const n = this.prgBanks16;
        this.setPrg16(0, this.prgBank);
        this.setPrg16(1, n - 1);
        this.setChr8(0);
    }

    writeRegister(addr, val) {
        const n = this.prgBanks16;
        this.prgBank = (val & Mapper.bankMask(n)) % n;
        this.updateBanks();
    }

    saveRegs() { return { prgBank: this.prgBank }; }
    loadRegs(r) { this.prgBank = r.prgBank & 0xFF; }
}

// ============================================================================
// Mapper 3 (CNROM) - Gradius, Solomon's Key, Paperboy, ...
// ============================================================================
class Mapper3 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 3;
        this.chrBank = 0;
        this.prgRamEnabled = false;
    }

    load(prgRom, chrRom, mirroring, fourScreen) {
        super.load(prgRom, chrRom, mirroring, fourScreen);
        this.prgRamEnabled = false;
    }

    reset() { this.chrBank = 0; }

    updateBanks() {
        this.setPrg32(0);
        this.setChr8(this.chrBank);
    }

    writeRegister(addr, val) {
        const n = this.chrBanks8;
        this.chrBank = (val & Mapper.bankMask(n)) % n;
        this.updateBanks();
    }

    saveRegs() { return { chrBank: this.chrBank }; }
    loadRegs(r) { this.chrBank = r.chrBank & 0xFF; }
}

// ============================================================================
// Mapper 4 (MMC3) - Super Mario Bros. 3, Mega Man 3-6, Kirby, ...
// ============================================================================
//
// Revisions (this.rev, chosen in load()):
//   'mmc3b' (default) Sharp MMC3B/C, "new" IRQ: fires whenever the counter is 0
//                     after a clock (also after a reload with 0).
//   'mmc3a'           Sharp MMC3A / NEC, "old" IRQ: fires only if the counter
//                     went from non-zero to 0 by decrementing, or if it was
//                     reloaded to 0 after a $C001 reload request.
//   'mmc6'            old IRQ plus the MMC6's 1 KB PRG RAM at $7000-$7FFF with
//                     per-half read/write enables ($8000 bit 5, $A001 bits 7-4).
// Selection: NES 2.0 submapper (1 = MMC6, 4 = MMC3A/NEC; the iNES default is
// 'mmc3b') or `mapper.revOverride` ('mmc3b'|'mmc3a'|'mmc6'; nes.loadROM sets it
// from opts.mapperRev).  Mapper 206 always stays 'mmc3b'.
class Mapper4 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 4;
        this.rev = 'mmc3b';
        this.revOverride = null;
        this.mmc6RamEn = false;      // MMC6: $8000 bit 5
        this.mmc6Ctl = 0;            // MMC6: $A001 bits 7-4
        this.bankSelect = 0;
        this.bankData = new Uint8Array(8);
        this.prgMode = 0;
        this.chrMode = 0;
        this.irqCounter = 0;
        this.irqLatch = 0;
        this.irqEnabled = false;
        this.irqReload = false;
    }

    static resolveRev(override, submapper) {
        if (override === 'mmc3b' || override === 'mmc3a' || override === 'mmc6') return override;
        return submapper === 1 ? 'mmc6' : submapper === 4 ? 'mmc3a' : 'mmc3b';
    }

    load(prgRom, chrRom, mirroring, fourScreen) {
        this.rev = this.id === 4 ? Mapper4.resolveRev(this.revOverride, this.submapper | 0) : 'mmc3b';
        // MMC6 PRG RAM has its own access rules; the plain MMC3 path stays untouched (hot path)
        if (this.rev === 'mmc6') {
            this.cpuRead = Mapper4.prototype.cpuReadMmc6;
            this.cpuWrite = Mapper4.prototype.cpuWriteMmc6;
        } else {
            delete this.cpuRead;
            delete this.cpuWrite;
        }
        super.load(prgRom, chrRom, mirroring, fourScreen);
    }

    // MMC6: 1 KB at $7000-$7FFF (mirrored), two 512-byte halves. $A001: bit 7 read
    // $7200-$73FF, bit 6 write it, bit 5 read $7000-$71FF, bit 4 write it; writes
    // need the read enable of the same half. A half without read enable reads 0
    // (like the disabled RAM of the other mappers here); $6000-$6FFF has no RAM.
    cpuReadMmc6(addr) {
        if (addr >= 0x8000) return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
        if (addr >= 0x7000 && (this.mmc6Ctl & ((addr & 0x200) ? 0x80 : 0x20))) return this.prgRam[addr & 0x3FF];
        return 0;
    }

    cpuWriteMmc6(addr, val) {
        if (addr >= 0x8000) { this.writeRegister(addr, val); return; }
        if (addr < 0x7000) return;
        const rd = (addr & 0x200) ? 0x80 : 0x20, wr = (addr & 0x200) ? 0x40 : 0x10;
        if ((this.mmc6Ctl & rd) && (this.mmc6Ctl & wr)) this.prgRam[addr & 0x3FF] = val;
    }

    reset() {
        this.mmc6RamEn = false;
        this.mmc6Ctl = 0;
        this.bankSelect = 0;
        this.bankData.set([0, 2, 4, 5, 6, 7, 0, 1]);
        this.prgMode = 0;
        this.chrMode = 0;
        this.irqCounter = 0;
        this.irqLatch = 0;
        this.irqEnabled = false;
        this.irqReload = false;
        this.prgRamEnabled = true;
        this.prgRamWritable = true;
        if (this.nes && this.nes.cpu) this.nes.cpu.setIRQ(IRQ_MAPPER, false);
    }

    updateBanks() {
        const d = this.bankData;
        const last = this.prgBanks8 - 1, last2 = this.prgBanks8 - 2;
        const r6 = d[6] & 0x3F, r7 = d[7] & 0x3F;
        if (this.prgMode === 0) {
            this.setPrg8(0, r6); this.setPrg8(1, r7); this.setPrg8(2, last2 + this.prgBanks8); this.setPrg8(3, last);
        } else {
            this.setPrg8(0, last2 + this.prgBanks8); this.setPrg8(1, r7); this.setPrg8(2, r6); this.setPrg8(3, last);
        }
        // CHR: chrMode 0 -> 2KB banks at $0000/$0800, 1KB at $1000-$1FFF; mode 1 swaps halves
        const a = this.chrMode ? 4 : 0, b = this.chrMode ? 0 : 4;
        const r0 = d[0] & 0xFE, r1 = d[1] & 0xFE;
        this.setChr1(a, r0); this.setChr1(a + 1, r0 + 1);
        this.setChr1(a + 2, r1); this.setChr1(a + 3, r1 + 1);
        this.setChr1(b, d[2]); this.setChr1(b + 1, d[3]);
        this.setChr1(b + 2, d[4]); this.setChr1(b + 3, d[5]);
    }

    writeRegister(addr, val) {
        const even = (addr & 1) === 0;
        switch ((addr >> 13) & 3) {
            case 0:
                if (even) {
                    this.bankSelect = val & 7;
                    this.prgMode = (val >> 6) & 1;
                    this.chrMode = (val >> 7) & 1;
                    this.mmc6RamEn = (val & 0x20) !== 0;
                    if (!this.mmc6RamEn) this.mmc6Ctl = 0;   // MMC6: RAM off forces $A001 to 0
                } else {
                    this.bankData[this.bankSelect] = val;
                }
                this.updateBanks();
                break;
            case 1:
                if (even) {
                    if (!this.fourScreen) this.mirroring = (val & 1) ? 0 : 1;
                } else if (this.rev === 'mmc6') {
                    if (this.mmc6RamEn) this.mmc6Ctl = val & 0xF0;   // ignored while $8000 bit 5 is 0
                } else {
                    this.prgRamEnabled = (val & 0x80) !== 0;
                    this.prgRamWritable = (val & 0x40) === 0;
                }
                break;
            case 2:
                if (even) {
                    this.irqLatch = val;
                } else {
                    this.irqCounter = 0;
                    this.irqReload = true;
                }
                break;
            default:
                if (even) {
                    this.irqEnabled = false;
                    this.nes.cpu.setIRQ(IRQ_MAPPER, false);  // acknowledge
                } else {
                    this.irqEnabled = true;
                }
        }
    }

    // IRQ counter clock: called by the PPU on each (M2-filtered) rise of PPU
    // A12 - once per rendered line with the usual pattern-table setup, also
    // for A12 toggles through $2006/$2007. Sharp/"new" behaviour: the IRQ is
    // raised whenever the counter is 0 after the clock (also when it was
    // reloaded with 0).
    a12Rise() {
        const was = this.irqCounter, reload = this.irqReload;
        if (was === 0 || reload) {
            this.irqCounter = this.irqLatch;
        } else {
            this.irqCounter--;
        }
        this.irqReload = false;
        // 'mmc3a'/'mmc6' (old behaviour): no IRQ for a reload to 0 unless it was requested via $C001
        if (this.irqCounter === 0 && this.irqEnabled && (this.rev === 'mmc3b' || was !== 0 || reload)) {
            this.nes.cpu.setIRQ(IRQ_MAPPER, true);
        }
    }

    saveRegs() {
        return {
            bankSelect: this.bankSelect, bankData: stateArray(this.bankData),
            prgMode: this.prgMode, chrMode: this.chrMode,
            irqCounter: this.irqCounter, irqLatch: this.irqLatch,
            irqEnabled: this.irqEnabled, irqReload: this.irqReload,
            prgRamEnabled: this.prgRamEnabled, prgRamWritable: this.prgRamWritable,
            rev: this.rev, mmc6RamEn: this.mmc6RamEn, mmc6Ctl: this.mmc6Ctl
        };
    }

    // The revision belongs to the cartridge: a state saved with another one is rejected
    // (states without `rev` predate the revisions and mean 'mmc3b').
    loadState(s) {
        const rev = s && s.regs && s.regs.rev;
        if (rev !== undefined ? rev !== this.rev : this.rev !== 'mmc3b') return false;
        return super.loadState(s);
    }

    loadRegs(r) {
        this.bankSelect = r.bankSelect & 7;
        for (let i = 0; i < 8; i++) this.bankData[i] = (r.bankData && r.bankData[i]) | 0;
        this.prgMode = r.prgMode ? 1 : 0;
        this.chrMode = r.chrMode ? 1 : 0;
        this.irqCounter = r.irqCounter & 0xFF;
        this.irqLatch = r.irqLatch & 0xFF;
        this.irqEnabled = !!r.irqEnabled;
        this.irqReload = !!r.irqReload;
        this.prgRamEnabled = r.prgRamEnabled !== false;
        this.prgRamWritable = r.prgRamWritable !== false;
        this.mmc6RamEn = !!r.mmc6RamEn;
        this.mmc6Ctl = (r.mmc6Ctl | 0) & 0xF0;
        // the CPU saves its own IRQ line state
    }
}

// ============================================================================
// Mapper 7 (AxROM) - Battletoads, Marble Madness, RC Pro-Am, ...
// ============================================================================
class Mapper7 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 7;
        this.prgBank = 0;
        this.prgRamEnabled = false;
        this.mirroring = 2;
    }

    load(prgRom, chrRom, mirroring, fourScreen) {
        super.load(prgRom, chrRom, mirroring, fourScreen);
        this.prgRamEnabled = false;
        this.mirroring = 2;
    }

    reset() { this.prgBank = 0; }

    updateBanks() {
        this.setPrg32(this.prgBank);
        this.setChr8(0);
    }

    writeRegister(addr, val) {
        this.prgBank = (val & 7) % this.prgBanks32;
        this.mirroring = (val & 0x10) ? 3 : 2;
        this.updateBanks();
    }

    saveRegs() { return { prgBank: this.prgBank }; }
    loadRegs(r) { this.prgBank = r.prgBank & 7; }
}

// ============================================================================
// Mapper 9 (MMC2) - Punch-Out!!
// ============================================================================
class Mapper9 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 9;
        this.prgBank = 0;
        this.chrBank0FD = 0; this.chrBank0FE = 0;
        this.chrBank1FD = 0; this.chrBank1FE = 0;
        this.latch0 = 0xFD;
        this.latch1 = 0xFD;
    }

    reset() {
        this.prgBank = 0;
        this.chrBank0FD = this.chrBank0FE = this.chrBank1FD = this.chrBank1FE = 0;
        this.latch0 = 0xFD;
        this.latch1 = 0xFD;
    }

    updateBanks() {
        this.setPrg8(0, this.prgBank);
        this.setPrg8(1, this.prgBanks8 - 3 + this.prgBanks8);
        this.setPrg8(2, this.prgBanks8 - 2);
        this.setPrg8(3, this.prgBanks8 - 1);
        this.updateChr0();
        this.updateChr1();
    }

    updateChr0() { this.setChr4(0, this.latch0 === 0xFD ? this.chrBank0FD : this.chrBank0FE); }
    updateChr1() { this.setChr4(1, this.latch1 === 0xFD ? this.chrBank1FD : this.chrBank1FE); }

    writeRegister(addr, val) {
        switch ((addr >> 12) & 7) {
            case 2: this.prgBank = val & 0x0F; this.updateBanks(); break;       // $A000
            case 3: this.chrBank0FD = val & 0x1F; this.updateChr0(); break;    // $B000
            case 4: this.chrBank0FE = val & 0x1F; this.updateChr0(); break;    // $C000
            case 5: this.chrBank1FD = val & 0x1F; this.updateChr1(); break;    // $D000
            case 6: this.chrBank1FE = val & 0x1F; this.updateChr1(); break;    // $E000
            case 7: if (!this.fourScreen) this.mirroring = (val & 1) ? 0 : 1; break; // $F000
        }
    }

    ppuRead(addr) {
        addr &= 0x1FFF;
        const v = this.chrData[this.chrMap[addr >> 10] + (addr & 0x3FF)];
        // Latches change after the fetch. Left pattern table: exactly $0FD8 / $0FE8;
        // right: $1FD8-$1FDF / $1FE8-$1FEF.
        if ((addr & 0x0FF8) === 0x0FD8 || (addr & 0x0FF8) === 0x0FE8) {
            if (addr === 0x0FD8) {
                if (this.latch0 !== 0xFD) { this.latch0 = 0xFD; this.updateChr0(); }
            } else if (addr === 0x0FE8) {
                if (this.latch0 !== 0xFE) { this.latch0 = 0xFE; this.updateChr0(); }
            } else if ((addr & 0x1FF8) === 0x1FD8) {
                if (this.latch1 !== 0xFD) { this.latch1 = 0xFD; this.updateChr1(); }
            } else if ((addr & 0x1FF8) === 0x1FE8) {
                if (this.latch1 !== 0xFE) { this.latch1 = 0xFE; this.updateChr1(); }
            }
        }
        return v;
    }

    saveRegs() {
        return {
            prgBank: this.prgBank,
            chrBank0FD: this.chrBank0FD, chrBank0FE: this.chrBank0FE,
            chrBank1FD: this.chrBank1FD, chrBank1FE: this.chrBank1FE,
            latch0: this.latch0, latch1: this.latch1
        };
    }

    loadRegs(r) {
        this.prgBank = r.prgBank & 0x0F;
        this.chrBank0FD = r.chrBank0FD & 0x1F; this.chrBank0FE = r.chrBank0FE & 0x1F;
        this.chrBank1FD = r.chrBank1FD & 0x1F; this.chrBank1FE = r.chrBank1FE & 0x1F;
        this.latch0 = r.latch0 === 0xFE ? 0xFE : 0xFD;
        this.latch1 = r.latch1 === 0xFE ? 0xFE : 0xFD;
    }
}

// ============================================================================
// Mapper 66 (GxROM) - SMB + Duck Hunt, Dragon Power, ...
// ============================================================================
class Mapper66 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 66;
        this.prgBank = 0;
        this.chrBank = 0;
        this.prgRamEnabled = false;
    }

    load(prgRom, chrRom, mirroring, fourScreen) {
        super.load(prgRom, chrRom, mirroring, fourScreen);
        this.prgRamEnabled = false;
    }

    reset() { this.prgBank = 0; this.chrBank = 0; }

    updateBanks() {
        this.setPrg32(this.prgBank);
        this.setChr8(this.chrBank);
    }

    writeRegister(addr, val) {
        this.chrBank = val & 3;
        this.prgBank = (val >> 4) & 3;
        this.updateBanks();
    }

    saveRegs() { return { prgBank: this.prgBank, chrBank: this.chrBank }; }
    loadRegs(r) { this.prgBank = r.prgBank & 3; this.chrBank = r.chrBank & 3; }
}

// ============================================================================
// Mapper 71 (Camerica/Codemasters) - Micro Machines, Fire Hawk, ...
// ============================================================================
class Mapper71 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 71;
        this.prgBank = 0;
        this.prgRamEnabled = false;
    }

    load(prgRom, chrRom, mirroring, fourScreen) {
        super.load(prgRom, chrRom, mirroring, fourScreen);
        this.prgRamEnabled = false;
    }

    reset() { this.prgBank = 0; }

    updateBanks() {
        this.setPrg16(0, this.prgBank);
        this.setPrg16(1, this.prgBanks16 - 1);
        this.setChr8(0);
    }

    writeRegister(addr, val) {
        if (addr >= 0xC000) {
            this.prgBank = val & 0x0F;
            this.updateBanks();
        } else if (addr >= 0x9000 && addr < 0xA000) {
            // Fire Hawk only: bit 4 selects the single-screen nametable
            this.mirroring = (val & 0x10) ? 3 : 2;
        }
    }

    saveRegs() { return { prgBank: this.prgBank }; }
    loadRegs(r) { this.prgBank = r.prgBank & 0x0F; }
}

// ============================================================================
// Extra simple mappers sharing the same base (optional; need cases in nes.js)
// ============================================================================

// Mapper 11 (Color Dreams): PRG 32 KB = bits 0-1, CHR 8 KB = bits 4-7
class Mapper11 extends Mapper {
    constructor(nes) { super(nes); this.id = 11; this.reg = 0; this.prgRamEnabled = false; }
    load(prgRom, chrRom, mirroring, fourScreen) {
        super.load(prgRom, chrRom, mirroring, fourScreen);
        this.prgRamEnabled = false;
    }
    reset() { this.reg = 0; }
    updateBanks() { this.setPrg32(this.reg & 3); this.setChr8(this.reg >> 4); }
    writeRegister(addr, val) { this.reg = val; this.updateBanks(); }
    saveRegs() { return { reg: this.reg }; }
    loadRegs(r) { this.reg = r.reg & 0xFF; }
}

// Mapper 34: BNROM (CHR RAM; PRG 32 KB at $8000-$FFFF) and NINA-001
// (CHR ROM; registers at $7FFD-$7FFF, PRG RAM at $6000-$7FFF)
class Mapper34 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 34;
        this.regs6000 = true;       // NINA-001 registers at $7FFD-$7FFF
        this.prgReg = 0; this.chr0 = 0; this.chr1 = 0;
        this.nina = false;
    }
    load(prgRom, chrRom, mirroring, fourScreen) {
        this.nina = !!(chrRom && chrRom.length > 0);
        super.load(prgRom, chrRom, mirroring, fourScreen);
        this.prgRamEnabled = this.nina;
    }
    reset() { this.prgReg = 0; this.chr0 = 0; this.chr1 = 1; }
    updateBanks() {
        this.setPrg32(this.prgReg);
        if (this.nina) { this.setChr4(0, this.chr0); this.setChr4(1, this.chr1); }
        else this.setChr8(0);
    }
    writeRegister(addr, val) {
        if (!this.nina) { this.prgReg = val; this.updateBanks(); }
    }
    writeLow(addr, val) {
        if (!this.nina) return;
        if (addr === 0x7FFD) this.prgReg = val & 1;
        else if (addr === 0x7FFE) this.chr0 = val & 0x0F;
        else if (addr === 0x7FFF) this.chr1 = val & 0x0F;
        else return;
        this.updateBanks();
    }
    saveRegs() { return { prgReg: this.prgReg, chr0: this.chr0, chr1: this.chr1, nina: this.nina }; }
    loadRegs(r) { this.prgReg = r.prgReg & 0xFF; this.chr0 = r.chr0 & 0x0F; this.chr1 = r.chr1 & 0x0F; }
}

// Mapper 87: CHR 8 KB bank via writes to $6000-$7FFF, bits swapped (b0<->b1)
class Mapper87 extends Mapper {
    constructor(nes) { super(nes); this.id = 87; this.regs6000 = true; this.chrBank = 0; this.prgRamEnabled = false; }
    load(prgRom, chrRom, mirroring, fourScreen) {
        super.load(prgRom, chrRom, mirroring, fourScreen);
        this.prgRamEnabled = false;
    }
    reset() { this.chrBank = 0; }
    updateBanks() { this.setPrg32(0); this.setChr8(this.chrBank); }
    cpuWrite(addr, val) {
        if (addr >= 0x6000 && addr < 0x8000) {
            this.chrBank = ((val & 1) << 1) | ((val >> 1) & 1);
            this.updateBanks();
        }
    }
    saveRegs() { return { chrBank: this.chrBank }; }
    loadRegs(r) { this.chrBank = r.chrBank & 3; }
}

// Mapper 206 (DxROM / Namco 108): MMC3 bank registers only; no IRQ, no
// mirroring control, no PRG RAM, fixed PRG/CHR layout (mode 0).
class Mapper206 extends Mapper4 {
    constructor(nes) {
        super(nes);
        this.id = 206;
        this.a12Rise = null;    // no IRQ counter: the PPU skips the A12 hook
    }
    load(prgRom, chrRom, mirroring, fourScreen) {
        super.load(prgRom, chrRom, mirroring, fourScreen);
        this.prgRamEnabled = false;
    }
    writeRegister(addr, val) {
        if (addr >= 0xA000) return;
        if ((addr & 1) === 0) this.bankSelect = val & 7;
        else this.bankData[this.bankSelect] = (this.bankSelect < 6) ? (val & 0x3F) : (val & 0x0F);
        this.updateBanks();
    }
    loadRegs(r) { super.loadRegs(r); this.prgRamEnabled = false; this.prgMode = 0; this.chrMode = 0; }
}

// ============================================================================
// Mapper registry: iNES mapper number -> class (used by NES.loadROM)
// ============================================================================
const MAPPER_CLASSES = {
    0: Mapper,
    1: Mapper1,
    2: Mapper2,
    3: Mapper3,
    4: Mapper4,
    7: Mapper7,
    9: Mapper9,
    11: Mapper11,
    34: Mapper34,
    66: Mapper66,
    71: Mapper71,
    87: Mapper87,
    206: Mapper206
};

// ============================================================================
// Additional mappers (added later; registered at the very end of this file via
// Object.assign(MAPPER_CLASSES, ...)).  Behaviour per the NESdev wiki.
// ============================================================================

// ----------------------------------------------------------------------------
// Mapper 10 (MMC4 / FxROM) - Fire Emblem, Famicom Wars.
// Like MMC2 but: 16 KB PRG bank at $8000 ($A000 reg, 4 bits), last 16 KB fixed
// at $C000; latches are triggered by the ranges $0FD8-$0FDF / $0FE8-$0FEF
// (left table) and $1FD8-$1FDF / $1FE8-$1FEF (right table); 8 KB PRG RAM at
// $6000-$7FFF (battery in Fire Emblem; flag set by nes.js).  $B000/$C000 =
// left FD/FE 4 KB CHR bank, $D000/$E000 = right FD/FE, $F000 bit 0 mirroring
// (0 = vertical, 1 = horizontal).  The latch changes after the triggering
// fetch (that fetch still uses the old bank).  The power-on latch state is not
// documented on the wiki; both latches start at $FE here.
// ----------------------------------------------------------------------------
class Mapper10 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 10;
        this.prgBank = 0;
        this.chrBank0FD = 0; this.chrBank0FE = 0;
        this.chrBank1FD = 0; this.chrBank1FE = 0;
        this.latch0 = 0xFE;
        this.latch1 = 0xFE;
    }

    reset() {
        this.prgBank = 0;
        this.chrBank0FD = this.chrBank0FE = this.chrBank1FD = this.chrBank1FE = 0;
        this.latch0 = 0xFE;
        this.latch1 = 0xFE;
    }

    updateBanks() {
        this.setPrg16(0, this.prgBank);
        this.setPrg16(1, this.prgBanks16 - 1);
        this.updateChr0();
        this.updateChr1();
    }

    updateChr0() { this.setChr4(0, this.latch0 === 0xFD ? this.chrBank0FD : this.chrBank0FE); }
    updateChr1() { this.setChr4(1, this.latch1 === 0xFD ? this.chrBank1FD : this.chrBank1FE); }

    writeRegister(addr, val) {
        switch ((addr >> 12) & 7) {
            case 2: this.prgBank = val & 0x0F; this.updateBanks(); break;      // $A000
            case 3: this.chrBank0FD = val & 0x1F; this.updateChr0(); break;    // $B000
            case 4: this.chrBank0FE = val & 0x1F; this.updateChr0(); break;    // $C000
            case 5: this.chrBank1FD = val & 0x1F; this.updateChr1(); break;    // $D000
            case 6: this.chrBank1FE = val & 0x1F; this.updateChr1(); break;    // $E000
            case 7: if (!this.fourScreen) this.mirroring = (val & 1) ? 0 : 1; break; // $F000
        }
    }

    ppuRead(addr) {
        addr &= 0x1FFF;
        const v = this.chrData[this.chrMap[addr >> 10] + (addr & 0x3FF)];
        const lo = addr & 0x0FF8;
        if (lo === 0x0FD8 || lo === 0x0FE8) {
            const l = lo === 0x0FD8 ? 0xFD : 0xFE;
            if (addr < 0x1000) {
                if (this.latch0 !== l) { this.latch0 = l; this.updateChr0(); }
            } else if (this.latch1 !== l) { this.latch1 = l; this.updateChr1(); }
        }
        return v;
    }

    saveRegs() {
        return {
            prgBank: this.prgBank,
            chrBank0FD: this.chrBank0FD, chrBank0FE: this.chrBank0FE,
            chrBank1FD: this.chrBank1FD, chrBank1FE: this.chrBank1FE,
            latch0: this.latch0, latch1: this.latch1
        };
    }

    loadRegs(r) {
        this.prgBank = r.prgBank & 0x0F;
        this.chrBank0FD = r.chrBank0FD & 0x1F; this.chrBank0FE = r.chrBank0FE & 0x1F;
        this.chrBank1FD = r.chrBank1FD & 0x1F; this.chrBank1FE = r.chrBank1FE & 0x1F;
        this.latch0 = r.latch0 === 0xFD ? 0xFD : 0xFE;
        this.latch1 = r.latch1 === 0xFD ? 0xFD : 0xFE;
    }
}

// ----------------------------------------------------------------------------
// Konami VRC IRQ (shared by VRC4 and VRC6).  CPU-cycle based:
//  - control: bit0 A (enable after acknowledge), bit1 E (enable), bit2 M
//    (1 = cycle mode, 0 = scanline mode).
//  - Writing control acknowledges the IRQ, copies A, and when E is set loads
//    counter = latch and prescaler = 341.
//  - Acknowledge register: clears the IRQ and sets E = A.
//  - Cycle mode clocks the counter every CPU cycle; scanline mode runs a
//    prescaler (-3 per CPU cycle, from 341; clock the counter when it reaches
//    <= 0, then += 341), i.e. one counter clock every 113.67 CPU cycles
//    (114,114,113 pattern).
//  - A counter clock: if counter == $FF { counter = latch; assert IRQ } else
//    counter++.  So the IRQ asserts 256-latch counter clocks after enabling.
// ----------------------------------------------------------------------------
class VrcIrq {
    constructor(mapper) {
        this.mapper = mapper;
        this.reset();
    }

    reset() {
        this.latch = 0; this.counter = 0; this.prescaler = 341;
        this.ack = false; this.enabled = false; this.cycleMode = false;
    }

    setLine(on) {
        const nes = this.mapper.nes;
        if (nes && nes.cpu) nes.cpu.setIRQ(IRQ_MAPPER, on);
    }

    writeControl(v) {
        this.ack = (v & 1) !== 0;
        this.enabled = (v & 2) !== 0;
        this.cycleMode = (v & 4) !== 0;
        this.setLine(false);
        if (this.enabled) { this.counter = this.latch; this.prescaler = 341; }
    }

    acknowledge() {
        this.setLine(false);
        this.enabled = this.ack;
    }

    clock(cycles) {
        if (!this.enabled) return;
        if (this.cycleMode) {
            while (cycles > 0) {
                const need = 256 - this.counter;       // clocks until overflow
                if (cycles < need) { this.counter += cycles; return; }
                cycles -= need;
                this.counter = this.latch;
                this.setLine(true);
            }
        } else {
            while (cycles > 0) {
                const k = Math.ceil(this.prescaler / 3);  // cycles until prescaler <= 0
                if (k > cycles) { this.prescaler -= 3 * cycles; return; }
                cycles -= k;
                this.prescaler += 341 - 3 * k;
                if (this.counter === 0xFF) { this.counter = this.latch; this.setLine(true); }
                else this.counter++;
            }
        }
    }

    save() {
        return { latch: this.latch, counter: this.counter, prescaler: this.prescaler,
            ack: this.ack, enabled: this.enabled, cycleMode: this.cycleMode };
    }

    load(r) {
        r = r || {};
        this.latch = r.latch & 0xFF; this.counter = r.counter & 0xFF;
        const p = r.prescaler | 0;
        this.prescaler = (p >= 1 && p <= 341) ? p : 341;
        this.ack = !!r.ack; this.enabled = !!r.enabled; this.cycleMode = !!r.cycleMode;
    }
}

// ----------------------------------------------------------------------------
// VRC2 / VRC4 (mappers 21, 22, 23, 25).  Register select lines A0/A1 are
// taken from different CPU address lines per board; without a submapper the
// lines of all variants sharing a mapper number are ORed (as other emulators
// do):  21 = VRC4a (A1,A2) | VRC4c (A6,A7);  22 = VRC2a (A1,A0);
// 23 = VRC2b/VRC4f (A0,A1) | VRC4e (A2,A3);  25 = VRC2c/VRC4b (A1,A0) |
// VRC4d (A3,A2).  Normalised register ($x000..$x003):
//  $8000 PRG0 (5 bits; 4 on VRC2) | $A000 PRG1 | $9000/$9001 mirroring
//  (VRC4: 0 V,1 H,2 single lower,3 single upper; VRC2: bit 0 only) |
//  $9002/$9003 (VRC4) bit0 WRAM enable, bit1 PRG swap mode | $B000-$E003 CHR
//  1 KB banks: even reg = low nibble, odd = high 5 bits (VRC2: 4 bits) |
//  $F000-$F003 (VRC4) IRQ: latch lo, latch hi, control, acknowledge.
// PRG: normal $8000=P0 $A000=P1 $C000=second-last $E000=last; swap mode
// exchanges $8000 and $C000.  Mapper 23/25 without a submapper are treated as
// VRC4 (superset).  A NES 2.0 submapper selects the exact board (load()):
// 21.1 VRC4a, 21.2 VRC4c, 23.1 VRC4f, 23.2 VRC4e, 23.3 VRC2b, 25.1 VRC4b,
// 25.2 VRC4d, 25.3 VRC2c - only that board's address lines are decoded and
// the VRC2 boards lose the VRC4 extras (IRQ, swap mode, 2-bit mirroring).
// VRC2 "microwire" latch (NESdev "VRC2 and VRC4"): VRC2 boards without PRG
// RAM have a 1-bit latch at $6000-$6FFF instead (written from bit 0).  Reads
// of $6000-$6FFF return open bus in bits 7-1 and in bit 0 the latch (VRC2b:
// Contra (J) and Ganbare Goemon 2 rely on it) or 0 where the board grounds
// the input (VRC2a, mapper 22); $7000-$7FFF is open bus.  The latch is used
// for mapper 22 and 23.3 unless the header says the cartridge has RAM
// (battery flag or a NES 2.0 RAM size); VRC2c (25.3) always has RAM.
// Simplification: VRC4 WRAM enable defaults to enabled at power-on.
// ----------------------------------------------------------------------------
class MapperVRC24 extends Mapper {
    constructor(nes, id, a0Mask, a1Mask, isVrc4, chrShift) {
        super(nes);
        this.id = id;
        this.a0Mask = a0Mask; this.a1Mask = a1Mask;
        this.isVrc4 = isVrc4;
        this.chrShift = chrShift;       // 1 on VRC2a: CHR bank number >> 1
        this.prgReg = [0, 0];
        this.chrReg = new Uint16Array(8);
        this.swapMode = 0;
        this.irq = new VrcIrq(this);
        this.hasLatch = false;          // VRC2 without PRG RAM: 1-bit latch at $6000-$6FFF
        this.latchReads = false;        // the latch is readable in bit 0 (else bit 0 reads 0)
        this.latch = 0;
    }

    load(prgRom, chrRom, mirroring, fourScreen) {
        const BOARDS = {                // [A0 mask, A1 mask, VRC4?] per mapper.submapper
            21: { 1: [0x02, 0x04, true], 2: [0x40, 0x80, true] },
            23: { 1: [0x01, 0x02, true], 2: [0x04, 0x08, true], 3: [0x01, 0x02, false] },
            25: { 1: [0x02, 0x01, true], 2: [0x08, 0x04, true], 3: [0x02, 0x01, false] }
        };
        const b = BOARDS[this.id] && BOARDS[this.id][this.submapper | 0];
        if (b) { this.a0Mask = b[0]; this.a1Mask = b[1]; this.isVrc4 = b[2]; }
        const hasRam = this.battery || this.prgRamSize > 0 || this.prgNvramSize > 0;
        this.hasLatch = !this.isVrc4 && this.id !== 25 && !hasRam;
        this.latchReads = this.id !== 22;
        super.load(prgRom, chrRom, mirroring, fourScreen);
    }

    reset() {
        this.prgReg = [0, 0];
        this.chrReg.fill(0);
        this.swapMode = 0;
        this.prgRamEnabled = true;
        this.latch = 0;
        this.irq.reset();
        this.irq.setLine(false);
    }

    // $6000-$7FFF on a latch board: no RAM.  Open bus is the CPU's data bus
    // latch (for absolute addressing the high byte of the address).
    cpuRead(addr) {
        if (addr >= 0x8000 || !this.hasLatch) return super.cpuRead(addr);
        const cpu = this.nes && this.nes.cpu;
        const bus = (cpu && typeof cpu.bus === 'number') ? cpu.bus & 0xFF : addr >> 8;
        if (addr >= 0x7000) return bus;
        return (bus & 0xFE) | (this.latchReads ? this.latch : 0);
    }

    cpuWrite(addr, val) {
        if (addr >= 0x8000 || !this.hasLatch) { super.cpuWrite(addr, val); return; }
        if (addr >= 0x6000 && addr < 0x7000) this.latch = val & 1;
    }

    updateBanks() {
        const n = this.prgBanks8, last = n - 1, second = n - 2 + n;
        const p0 = this.prgReg[0], p1 = this.prgReg[1];
        if (this.swapMode) {
            this.setPrg8(0, second); this.setPrg8(1, p1); this.setPrg8(2, p0); this.setPrg8(3, last);
        } else {
            this.setPrg8(0, p0); this.setPrg8(1, p1); this.setPrg8(2, second); this.setPrg8(3, last);
        }
        for (let i = 0; i < 8; i++) this.setChr1(i, this.chrReg[i] >> this.chrShift);
    }

    writeRegister(addr, val) {
        let idx = 0;
        if (addr & this.a0Mask) idx |= 1;
        if (addr & this.a1Mask) idx |= 2;
        const area = (addr >> 12) & 7;
        switch (area) {
            case 0: this.prgReg[0] = val & (this.isVrc4 ? 0x1F : 0x0F); this.updateBanks(); break;
            case 2: this.prgReg[1] = val & (this.isVrc4 ? 0x1F : 0x0F); this.updateBanks(); break;
            case 1:
                if (this.isVrc4) {
                    if (idx < 2) { if (!this.fourScreen) this.mirroring = [1, 0, 2, 3][val & 3]; }
                    else {
                        this.prgRamEnabled = (val & 1) !== 0;
                        this.swapMode = (val >> 1) & 1;
                        this.updateBanks();
                    }
                } else if (!this.fourScreen) {
                    this.mirroring = (val & 1) ? 0 : 1;
                }
                break;
            case 3: case 4: case 5: case 6: {
                const n = (area - 3) * 2 + (idx >> 1);
                if (idx & 1) this.chrReg[n] = (this.chrReg[n] & 0x0F) | ((val & (this.isVrc4 ? 0x1F : 0x0F)) << 4);
                else this.chrReg[n] = (this.chrReg[n] & 0x1F0) | (val & 0x0F);
                this.updateBanks();
                break;
            }
            case 7:
                if (!this.isVrc4) break;
                if (idx === 0) this.irq.latch = (this.irq.latch & 0xF0) | (val & 0x0F);
                else if (idx === 1) this.irq.latch = (this.irq.latch & 0x0F) | ((val & 0x0F) << 4);
                else if (idx === 2) this.irq.writeControl(val);
                else this.irq.acknowledge();
                break;
        }
    }

    saveRegs() {
        return { prgReg: this.prgReg.slice(), chrReg: stateArray(this.chrReg), swapMode: this.swapMode,
            prgRamEnabled: this.prgRamEnabled, latch: this.latch, irq: this.irq.save() };
    }

    loadRegs(r) {
        this.latch = r.latch & 1;
        this.prgReg = [(r.prgReg && r.prgReg[0]) & 0x1F, (r.prgReg && r.prgReg[1]) & 0x1F];
        for (let i = 0; i < 8; i++) this.chrReg[i] = ((r.chrReg && r.chrReg[i]) | 0) & 0x1FF;
        this.swapMode = r.swapMode ? 1 : 0;
        this.prgRamEnabled = r.prgRamEnabled !== false;
        this.irq.load(r.irq);
    }
}

// VRC4 flavours own the IRQ clock hook; VRC2a (mapper 22) has no cpuClock.
// (On a VRC2 board selected by submapper the IRQ can never be enabled.)
class MapperVRC4x extends MapperVRC24 {
    cpuClock(cycles) { this.irq.clock(cycles); }
}
class Mapper21 extends MapperVRC4x {
    constructor(nes) { super(nes, 21, 0x02 | 0x40, 0x04 | 0x80, true, 0); }
}
class Mapper22 extends MapperVRC24 {
    constructor(nes) { super(nes, 22, 0x02, 0x01, false, 1); }
}
class Mapper23 extends MapperVRC4x {
    constructor(nes) { super(nes, 23, 0x01 | 0x04, 0x02 | 0x08, true, 0); }
}
class Mapper25 extends MapperVRC4x {
    constructor(nes) { super(nes, 25, 0x02 | 0x08, 0x01 | 0x04, true, 0); }
}

// ----------------------------------------------------------------------------
// Mapper 5 (MMC5 / ExROM) - Castlevania III, Just Breed, Koei games, ...
// Per the NESdev wiki "MMC5":
//  $5100 PRG mode (0 32K, 1 16K+16K, 2 16K+8K+8K, 3 4x8K; power-on 3) |
//  $5113 8K RAM at $6000 | $5114-$5117 PRG banks (bit 7 of $5114-$5116: 1 ROM,
//  0 RAM; $5117 always ROM, power-on $FF); 16K windows ignore bit 0, the 32K
//  window bits 0-1 | $5102 = 2 and $5103 = 1 enable PRG-RAM writes.
//  PRG RAM is emulated as the 64K superset (bank bits 0-2); `prgRam` is a
//  view of its first 8K bank, `batteryRam` the battery-backed part (NES 2.0
//  header size, else all 64K).
//  $5101 CHR mode (0 8K, 1 4K, 2 2K, 3 1K) | $5120-$5127 set A, $5128-$512B
//  set B (B covers $0000-$0FFF, mirrored to $1000-$1FFF) | $5130 upper bank
//  bits, stored with each bank write.  8x8 sprites: set A for everything;
//  8x16 sprites: A for sprites, B for the background; $2007 uses the set
//  written last.
//  $5104 ExRAM mode (0 nametable, 1 extended attributes, 2 RAM, 3 read-only
//  RAM) | $5105 nametable sources (2 bits each: CIRAM 0/1, ExRAM, fill) |
//  $5106/$5107 fill tile / colour | $5C00-$5FFF ExRAM (CPU reads in modes 2/3).
//  Extended attributes: per tile, ExRAM bits 0-5 select a 4K CHR bank (with
//  $5130 as bits 6-7) and bits 6-7 the palette.
//  $5205/$5206 8x8 multiplier.
//  Scanline IRQ: the chip watches the PPU's reads (busRead; every fetch hook
//  counts as one).  Three reads in a row from the same nametable address -
//  the two unused fetches at dots 337/339 and the first one of the next line
//  - mark a scanline, which takes effect with the following read (the
//  attribute fetch at dot 3, ppuScanline): first line of a frame: in-frame
//  set, counter = 0, pending cleared; later lines: counter + 1, pending set
//  when it equals $5203 (0 never matches).  /IRQ = pending AND enable ($5204
//  bit 7).  $5204 read: bit 7 pending (cleared by the read), bit 6 in-frame.
//  In-frame clears once the PPU has not read anything for 3 CPU cycles
//  (post-render line, rendering off); reading the NMI vector ($FFFA/$FFFB)
//  clears in-frame, the counter and the pending flag.
//  Vertical split ($5200 bit 7 enable, bit 6 right side, bits 0-4 tile
//  threshold; $5201 scroll; $5202 4K CHR bank): counted in tile fetches
//  (0-33 per line, two prefetched tiles first); in the split region the
//  nametable/attribute come from ExRAM at row (scroll + line, wrapping at
//  240) and the pattern from the $5202 bank with fine Y from that row.
//  Disabled in ExRAM modes 2/3.
// The PPU routes its fetches through ntFetch/atFetch/bgRead/sprRead (see
// PPU.setExtHook) and $2007 nametable accesses through ntRead/ntWrite.
// CHR registers (wiki "MMC5"): each holds 10 bits, latched at write time from
// ($5130 bits 1-0, D7-D0) shifted left by 3/2/1/0 for the 8K/4K/2K/1K mode
// that is set at that moment (bits that fall off are lost).  When fetching,
// the CURRENT mode picks the address lines: A19-A13 = stored bits 9-3; A12 =
// bit 2 (PPU A12 in 8K mode); A11 = bit 1 (PPU A11 in 4K/8K); A10 = bit 0
// (PPU A10 in 2K/4K/8K).  So a mode change after a write reproduces the
// hardware's bit shuffling.  Old savestates (unshifted values) are converted
// with the mode saved in them.
// MMC5A extras: $5209/$520A 16-bit timer, decremented every CPU cycle
// (cpuClock); the write of $5209 (low byte) starts it when the 16-bit value is
// not 0, $520A writes the high byte; 1 -> 0 sets the flag and stops it; the
// flag drives /IRQ (independent of $5204) and is read and cleared at bit 7 of
// $5209 (a running timer reads 0).  $5207/$5208 control the pins SL3 (bit 7)
// and CL3 (bit 6).  $5207 (write only): bits 7/6 direction (1 = input, the reset
// value; 0 = output), bits 1/0 connect SL3 / CL3 to the write / read strobe of
// $5800-$5BFF (idle high, low during an access; the direction is ignored then).
// $5208: a write sets the output levels, a read returns the pin levels.  No game
// board uses the pins: `extPins` (bits 7/6) is the level from outside, 0 because
// the wiki reports boards that tie them to ground; a strobe only lasts for the
// $5800 access itself, so a $5208 read always sees it high.
// $5800-$5BFF is a window for an external device; without one reads are open
// bus and writes go nowhere.
// Not implemented: reset detection.
// Simplification: ExRAM writes in modes 0/1 are accepted at any time.
// ----------------------------------------------------------------------------
const MMC5_IDLE_DOTS = 10;       // PPU dots (3 CPU cycles) without a PPU read: rendering has stopped

// MMC5 audio (NESdev "MMC5 audio"): two pulse channels like the 2A03 pulses
// without sweep ($5000-$5003, $5004-$5007; periods < 8 are not silenced) and
// an 8-bit PCM DAC ($5011 in write mode; writing 0 leaves the output and sets
// the PCM IRQ flag, $5010 bit 7 enables the IRQ, reading $5010 returns and
// clears it; with $5010 bit 0 set - read mode - $5011 writes are ignored and
// every byte the CPU reads from $8000-$BFFF is taken instead).Envelope and length counter are clocked together at ~240 Hz
// (every 7457 CPU cycles, no frame sequencer); the timers run at the APU rate
// (every other CPU cycle).  $5015: bits 0/1 enable the pulses / read back
// "length counter > 0".  Levels follow the APU mixer (pulses through the pulse
// table, PCM v like a DMC level of v on the TND table); the inverted polarity
// of the real chip is not reproduced (only a DC/phase difference).
const MMC5_LENGTH = new Uint8Array([
    10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14,
    12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30
]);
const MMC5_DUTY = new Uint8Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 1, 1, 1, 1, 1]);
const MMC5_FRAME_CYCLES = 7457;
const MMC5_PULSE_MIX = new Float64Array(31);
const MMC5_PCM_MIX = new Float64Array(256);
for (let i = 1; i < 31; i++) MMC5_PULSE_MIX[i] = 95.52 / (8128 / i + 100);
for (let i = 1; i < 256; i++) MMC5_PCM_MIX[i] = 163.67 / (24329 / i + 100);

class Mmc5Pulse {
    constructor() { this.reset(); }
    reset() {
        this.enabled = false; this.len = 0; this.period = 0; this.timer = 0;
        this.duty = 0; this.pos = 0; this.halt = false; this.constVol = false; this.vol = 0;
        this.envStart = false; this.envDiv = 0; this.envVol = 0; this.out = 0;
    }
    update() {
        this.out = (this.len > 0 && MMC5_DUTY[(this.duty << 3) | this.pos]) ? (this.constVol ? this.vol : this.envVol) : 0;
    }
    write(r, v) {
        if (r === 0) {
            this.duty = v >> 6; this.halt = (v & 0x20) !== 0; this.constVol = (v & 0x10) !== 0; this.vol = v & 15;
        } else if (r === 2) {
            this.period = (this.period & 0x700) | v;
        } else if (r === 3) {
            this.period = (this.period & 0xFF) | ((v & 7) << 8);
            if (this.enabled) this.len = MMC5_LENGTH[v >> 3];
            this.pos = 0;
            this.envStart = true;
        }
        this.update();
    }
    setEnabled(on) {
        this.enabled = on;
        if (!on) { this.len = 0; this.update(); }
    }
    // `ticks` APU cycles: the timer reloads with `period` and steps the sequencer when it passes 0
    clock(ticks) {
        const t = this.timer;
        if (ticks <= t) { this.timer = t - ticks; return; }
        ticks -= t + 1;
        const p = this.period + 1;
        this.pos = (this.pos + 1 + Math.floor(ticks / p)) & 7;
        this.timer = this.period - (ticks % p);
        this.update();
    }
    // ~240 Hz: envelope and length counter
    quarter() {
        if (this.envStart) { this.envStart = false; this.envVol = 15; this.envDiv = this.vol; }
        else if (this.envDiv > 0) this.envDiv--;
        else {
            this.envDiv = this.vol;
            if (this.envVol > 0) this.envVol--;
            else if (this.halt) this.envVol = 15;
        }
        if (!this.halt && this.len > 0) this.len--;
        this.update();
    }
    save() {
        return { enabled: this.enabled, len: this.len, period: this.period, timer: this.timer, duty: this.duty, pos: this.pos,
            halt: this.halt, constVol: this.constVol, vol: this.vol, envStart: this.envStart, envDiv: this.envDiv, envVol: this.envVol };
    }
    load(s) {
        this.reset();
        if (!s) return;
        this.enabled = !!s.enabled; this.len = s.len & 0xFF; this.period = s.period & 0x7FF;
        this.timer = Math.min(s.timer & 0x7FF, this.period); this.duty = s.duty & 3; this.pos = s.pos & 7;
        this.halt = !!s.halt; this.constVol = !!s.constVol; this.vol = s.vol & 15;
        this.envStart = !!s.envStart; this.envDiv = s.envDiv & 15; this.envVol = s.envVol & 15;
        this.update();
    }
}

class Mapper5 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 5;
        this.readSideEffects = true;            // $FFFA/$FFFB (frame end) and PCM read mode: see cpuRead
        this.ramAll = new Uint8Array(65536);
        this.prgRam = this.ramAll.subarray(0, 8192);
        this.exram = new Uint8Array(1024);
        this.prgReg = new Uint8Array(5);        // $5113-$5117
        this.chrRegs = new Uint16Array(12);     // $5120-$512B: 10 bits latched at write time, already shifted (see header)
        this.mapA = new Int32Array(8);
        this.mapB = new Int32Array(8);
        this.slotMem = [this.ramAll, this.ramAll, this.ramAll, this.ramAll, this.ramAll];   // $6000..$E000
        this.slotOff = new Int32Array(5);
        this.slotRam = new Uint8Array(5);
        this.tileMode = 0;      // background tile being fetched: 0 normal, 1 extended attribute, 2 split
        this.tileOff = 0;       // its 4K CHR offset (modes 1/2)
        this.tilePal = 0;
        this.tileFy = 0;
        this.pulse1 = new Mmc5Pulse(); this.pulse2 = new Mmc5Pulse();
        this.initRegs();
    }

    initRegs() {
        this.prgMode = 3; this.chrMode = 0;
        this.prot1 = 0; this.prot2 = 0;
        this.exMode = 3;
        this.ntMap = 0; this.fillTile = 0; this.fillAttr = 0;
        this.prgReg.fill(0xFF);
        this.chrRegs.fill(0);
        this.chrHi = 0; this.lastB = false;
        this.mulA = 0xFF; this.mulB = 0xFF;
        this.tileMode = 0; this.tileOff = 0; this.tilePal = 0; this.tileFy = 0;
        this.splitCtl = 0; this.splitScroll = 0; this.splitBank = 0;
        this.irqCompare = 0; this.irqEnabled = false; this.irqPending = false;
        this.inFrame = false; this.irqCounter = 0;
        this.lastRead = -1e9; this.lastAddr = -1; this.matchCount = 0;
        this.lineIrq = false;
        this.pulse1.reset(); this.pulse2.reset();
        this.pcm = 0; this.pcmIrqEn = false; this.pcmTrip = false; this.pcmMode = 0;
        this.apuPar = 0; this.frameCnt = MMC5_FRAME_CYCLES; this.level = 0;
        this.tmrCount = 0; this.tmrRun = false; this.tmrFlag = false;     // MMC5A timer
        this.pinCtl = 0xC0; this.pinOut = 0; this.extPins = 0;            // MMC5A CL3/SL3 pins ($5207/$5208)
    }

    // ---- IRQ (scanline + PCM share the cartridge /IRQ line) ----
    updateIrq() {
        this.lineIrq = this.irqEnabled;
        const nes = this.nes;
        if (nes && nes.cpu) nes.cpu.setIRQ(IRQ_MAPPER, (this.irqPending && this.irqEnabled) || (this.pcmTrip && this.pcmIrqEn) || this.tmrFlag);
    }

    // ---- expansion audio ----
    audioOutput() { return this.level; }

    mixAudio() { this.level = MMC5_PULSE_MIX[this.pulse1.out + this.pulse2.out] + MMC5_PCM_MIX[this.pcm]; }

    audioClock(n) {
        const t = this.apuPar + n;
        this.apuPar = t & 1;
        const ticks = t >> 1;
        if (ticks > 0) { this.pulse1.clock(ticks); this.pulse2.clock(ticks); }
        this.frameCnt -= n;
        while (this.frameCnt <= 0) {
            this.frameCnt += MMC5_FRAME_CYCLES;
            this.pulse1.quarter(); this.pulse2.quarter();
        }
        this.mixAudio();
    }

    cpuClock(cycles) {
        this.audioClock(cycles);
        if (this.tmrRun) {
            this.tmrCount -= cycles;
            if (this.tmrCount <= 0) { this.tmrCount = 0; this.tmrRun = false; this.tmrFlag = true; this.updateIrq(); }
        }
    }

    writeAudio(addr, val) {
        if (addr < 0x5008) {
            const r = addr & 3;
            if (r !== 1) (addr < 0x5004 ? this.pulse1 : this.pulse2).write(r, val);    // no sweep unit
        } else if (addr === 0x5010) {
            this.pcmMode = val & 1;
            this.pcmIrqEn = (val & 0x80) !== 0;
            this.updateIrq();
        } else if (addr === 0x5011) {
            if (this.pcmMode === 0) {
                if (val === 0) this.pcmTrip = true;
                else { this.pcmTrip = false; this.pcm = val; }
                this.updateIrq();
            }
        } else if (addr === 0x5015) {
            this.pulse1.setEnabled((val & 1) !== 0);
            this.pulse2.setEnabled((val & 2) !== 0);
        }
        this.mixAudio();
    }

    // Every PPU read (address on the PPU bus).  Three reads in a row from the
    // same nametable address announce a scanline; the read after them clocks
    // the counter.  A pause of 3 CPU cycles means the PPU is not rendering:
    // in-frame clears and the match starts over.
    busRead(addr) {
        const now = this.nes.ppu.dotClock;
        if (now - this.lastRead > MMC5_IDLE_DOTS) {
            this.inFrame = false;
            this.matchCount = 0;
            this.lastAddr = -1;
        }
        this.lastRead = now;
        if (this.matchCount >= 2) {
            this.matchCount = 0;
            this.ppuScanline();
        } else if (addr === this.lastAddr && addr >= 0x2000 && addr < 0x3000) {
            this.matchCount++;
        } else {
            this.matchCount = 0;
        }
        this.lastAddr = addr;
    }

    // Scanline detected.  Not in-frame (first line after vblank or after
    // rendering was off): in-frame set, counter 0, IRQ acknowledged.
    ppuScanline() {
        if (!this.inFrame) {
            this.inFrame = true;
            this.irqCounter = 0;
            this.irqPending = false;
        } else {
            this.irqCounter = (this.irqCounter + 1) & 0xFF;
            if (this.irqCounter === this.irqCompare) this.irqPending = true;
        }
        this.updateIrq();
    }

    // In-frame flag as seen now: cleared once the PPU has stopped reading
    inFrameNow() {
        if (this.inFrame && this.nes.ppu.dotClock - this.lastRead > MMC5_IDLE_DOTS) this.inFrame = false;
        return this.inFrame;
    }

    load(prgRom, chrRom, mirroring, fourScreen) {
        // Battery-backed part of the RAM: the NES 2.0 size if the header has one
        // (EKROM 8K, ETROM first 8K of 16K, EWROM 32K), else the whole 64K superset.
        const nv = this.prgNvramSize;
        this.batterySize = nv > 0 ? Math.min(65536, Math.ceil(nv / 8192) * 8192) : 65536;
        this.batteryView = this.ramAll.subarray(0, this.batterySize);
        super.load(prgRom, chrRom, mirroring, fourScreen);
        this.ntMap = mirroring === 1 ? 0x44 : 0x50;     // header layout until the game writes $5105
    }

    get batteryRam() { return this.batteryView || this.prgRam; }

    reset() {
        this.initRegs();
        this.ramAll.fill(0, Math.max(8192, this.battery ? this.batterySize | 0 : 0));
        this.exram.fill(0);
        this.updateIrq();
    }

    // ---- banking ----
    setSlot(s, ram, bank) {
        if (ram) { this.slotMem[s] = this.ramAll; this.slotOff[s] = (bank & 7) << 13; }
        else { this.slotMem[s] = this.prgRom; this.slotOff[s] = ((bank & 0x7F) % this.prgBanks8) << 13; }
        this.slotRam[s] = ram ? 1 : 0;
    }

    updateBanks() {
        const p = this.prgReg;
        this.setSlot(0, true, p[0]);
        switch (this.prgMode) {
            case 0: { const b = p[4] & 0x7C; for (let i = 0; i < 4; i++) this.setSlot(1 + i, false, b | i); break; }
            case 1: case 2: {
                const r = !(p[2] & 0x80), b = p[2] & 0x7E;
                this.setSlot(1, r, b); this.setSlot(2, r, b | 1);
                if (this.prgMode === 1) { const c = p[4] & 0x7E; this.setSlot(3, false, c); this.setSlot(4, false, c | 1); }
                else { this.setSlot(3, !(p[3] & 0x80), p[3]); this.setSlot(4, false, p[4]); }
                break;
            }
            default:
                for (let i = 1; i <= 3; i++) this.setSlot(i, !(p[i] & 0x80), p[i]);
                this.setSlot(4, false, p[4]);
        }
        for (let s = 1; s < 5; s++) if (!this.slotRam[s]) this.prgMap[s - 1] = this.slotOff[s];
        this.updateChr();
    }

    // Latched 10-bit value of a CHR register write: ($5130 bits, D7-D0) shifted by the mode's bank size
    chrLatch(val) { return (((this.chrHi << 8) | val) << (3 - this.chrMode)) & 0x3FF; }

    // 1K bank for PPU slot i (0-7) from a stored register value, in the current mode (PPU A12-A10 = i)
    chrBank(r, i) {
        switch (this.chrMode) {
            case 0: return (r & 0x3F8) | i;
            case 1: return (r & 0x3FC) | (i & 3);
            case 2: return (r & 0x3FE) | (i & 1);
            default: return r;
        }
    }

    updateChr() {
        const r = this.chrRegs, A = this.mapA, B = this.mapB, mode = this.chrMode;
        for (let i = 0; i < 8; i++) {
            let a, b;
            if (mode === 0) { a = this.chrBank(r[7], i); b = this.chrBank(r[11], i); }
            else if (mode === 1) { a = this.chrBank(r[i < 4 ? 3 : 7], i); b = this.chrBank(r[11], i); }
            else if (mode === 2) { a = this.chrBank(r[(i & 6) | 1], i); b = this.chrBank(r[(i & 2) ? 11 : 9], i); }
            else { a = r[i]; b = r[8 + (i & 3)]; }
            A[i] = (a % this.chrBanks1) << 10;
            B[i] = (b % this.chrBanks1) << 10;
        }
        this.chrMap = this.lastB ? B : A;      // $2007 accesses (base ppuRead/ppuWrite)
    }

    // ---- CPU bus ----
    ramWritable() { return (this.prot1 & 3) === 2 && (this.prot2 & 3) === 1; }

    cpuRead(addr) {
        if (addr >= 0x6000) {
            if (addr >= 0xFFFA && addr <= 0xFFFB) {       // NMI vector fetch: end of frame
                this.inFrame = false; this.irqCounter = 0; this.irqPending = false;
                this.updateIrq();
            }
            const s = (addr >> 13) - 3;
            const v = this.slotMem[s][this.slotOff[s] + (addr & 0x1FFF)];
            if (this.pcmMode && addr >= 0x8000 && addr < 0xC000) {     // PCM read mode: the byte read drives the DAC
                const nes = this.nes;
                if (nes.syncAPU) nes.syncAPU(nes.cpu.cycles + 1);      // the DAC changes in this very cycle
                if (v === 0) this.pcmTrip = true;
                else { this.pcmTrip = false; this.pcm = v; }
                this.updateIrq();
                this.mixAudio();
            }
            return v;
        }
        const v = this.readLow(addr);
        return v < 0 ? 0 : v;
    }

    // Levels of the MMC5A pins SL3 (bit 7) and CL3 (bit 6)
    pinLevels() {
        const c = this.pinCtl;
        const strobe = ((c & 2) << 6) | ((c & 1) << 6);      // pins used as $5800 strobes: idle high
        return strobe | (~strobe & 0xC0 & ((c & this.extPins) | (~c & this.pinOut)));
    }

    // $4020-$5FFF reads (NES.cpuRead); -1 = open bus
    readLow(addr) {
        if (addr >= 0x5800 && addr < 0x5C00) return -1;      // MMC5A external device: nothing attached
        if (addr >= 0x5C00) return this.exMode >= 2 ? this.exram[addr & 0x3FF] : -1;
        switch (addr) {
            case 0x5010: {
                const v = (this.pcmTrip && this.pcmIrqEn) ? 0x80 : 0;
                this.pcmTrip = false;
                this.updateIrq();
                return v;
            }
            case 0x5015: return (this.pulse1.len > 0 ? 1 : 0) | (this.pulse2.len > 0 ? 2 : 0);
            case 0x5204: {
                if (this.nes.syncPPU) this.nes.syncPPU();
                const v = (this.irqPending ? 0x80 : 0) | (this.inFrameNow() ? 0x40 : 0);
                this.irqPending = false;
                this.updateIrq();
                return v;
            }
            case 0x5208: return this.pinLevels() | (this.nes.cpu.bus & 0x3F);
            case 0x5209: {
                const v = this.tmrFlag ? 0x80 : 0;
                if (this.tmrFlag) { this.tmrFlag = false; this.updateIrq(); }
                return v;
            }
            case 0x5205: return (this.mulA * this.mulB) & 0xFF;
            case 0x5206: return (this.mulA * this.mulB) >> 8;
        }
        return -1;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x6000) {
            const s = (addr >> 13) - 3;
            if (this.slotRam[s] && this.ramWritable()) this.ramAll[this.slotOff[s] + (addr & 0x1FFF)] = val;
            return;
        }
        if (addr >= 0x5C00) {
            if (this.exMode !== 3) this.exram[addr & 0x3FF] = val;
            return;
        }
        if (addr >= 0x5120 && addr <= 0x512B) {
            const i = addr - 0x5120;
            this.chrRegs[i] = this.chrLatch(val);
            this.lastB = i >= 8;
            this.updateChr();
            return;
        }
        if (addr >= 0x5113 && addr <= 0x5117) {
            this.prgReg[addr - 0x5113] = val;
            this.updateBanks();
            return;
        }
        if (addr >= 0x5000 && addr <= 0x5015) { this.writeAudio(addr, val); return; }
        switch (addr) {
            case 0x5100: this.prgMode = val & 3; this.updateBanks(); break;
            case 0x5101: this.chrMode = val & 3; this.updateChr(); break;
            case 0x5102: this.prot1 = val & 3; break;
            case 0x5103: this.prot2 = val & 3; break;
            case 0x5104: this.exMode = val & 3; break;
            case 0x5105: this.ntMap = val; break;
            case 0x5106: this.fillTile = val; break;
            case 0x5107: this.fillAttr = val & 3; break;
            case 0x5130: this.chrHi = val & 3; break;
            case 0x5200: this.splitCtl = val; break;
            case 0x5201: this.splitScroll = val; break;
            case 0x5202: this.splitBank = val; break;
            case 0x5203: this.irqCompare = val; break;
            case 0x5204: this.irqEnabled = (val & 0x80) !== 0; this.updateIrq(); break;
            case 0x5205: this.mulA = val; break;
            case 0x5206: this.mulB = val; break;
            case 0x5207: this.pinCtl = val & 0xC3; break;
            case 0x5208: this.pinOut = val & 0xC0; break;
            case 0x5209:
                this.tmrCount = (this.tmrCount & 0xFF00) | val;
                this.tmrRun = this.tmrCount !== 0;
                break;
            case 0x520A:
                this.tmrCount = (this.tmrCount & 0xFF) | (val << 8);
                break;
        }
    }

    // ---- PPU bus ----
    // $2000-$3EFF through $2007
    ntRead(addr) {
        const src = (this.ntMap >> ((addr >> 9) & 6)) & 3;
        const o = addr & 0x3FF;
        if (src < 2) return this.nes.ppu.vram[(src << 10) | o];
        if (src === 2) return this.exMode <= 1 ? this.exram[o] : 0;
        return o >= 0x3C0 ? this.fillAttr * 0x55 : this.fillTile;
    }

    ntWrite(addr, val) {
        const src = (this.ntMap >> ((addr >> 9) & 6)) & 3;
        const o = addr & 0x3FF;
        if (src < 2) this.nes.ppu.vram[(src << 10) | o] = val;
        else if (src === 2 && this.exMode <= 1) this.exram[o] = val;
    }

    // Background nametable fetch (rendering)
    ntFetch(v, slot, line) {
        this.busRead(0x2000 | (v & 0xFFF));
        const sc = this.splitCtl;
        if ((sc & 0x80) && this.exMode <= 1 && ((sc & 0x40) ? slot >= (sc & 0x1F) : slot < (sc & 0x1F))) {
            const s = this.splitScroll;
            let y = s + line;
            if (s < 240) { if (y >= 240) y -= 240; } else if (y >= 256) y -= 256;
            const col = slot & 31;
            this.tileMode = 2;
            this.tileFy = y & 7;
            this.tileOff = ((this.splitBank << 2) % this.chrBanks1) << 10;
            const at = this.exram[0x3C0 | ((y >> 5) << 3) | (col >> 2)];
            this.tilePal = (at >> (((y >> 2) & 4) | (col & 2))) & 3;
            return this.exram[((y >> 3) << 5) | col];
        }
        if (this.exMode === 1) {
            const e = this.exram[v & 0x3FF];
            this.tileMode = 1;
            this.tilePal = e >> 6;
            this.tileOff = (((((this.chrHi & 3) << 6) | (e & 0x3F)) << 2) % this.chrBanks1) << 10;
        } else {
            this.tileMode = 0;
        }
        return this.ntRead(0x2000 | (v & 0xFFF));
    }

    atFetch(v) {
        this.busRead(0x23C0 | (v & 0x0C00) | ((v >> 4) & 0x38) | ((v >> 2) & 0x07));
        if (this.tileMode !== 0) return this.tilePal;
        const src = (this.ntMap >> ((v >> 9) & 6)) & 3;
        if (src === 3) return this.fillAttr;
        const o = 0x3C0 | ((v >> 4) & 0x38) | ((v >> 2) & 0x07);
        let at = src < 2 ? this.nes.ppu.vram[(src << 10) | o] : (this.exMode <= 1 ? this.exram[o] : 0);
        if (v & 0x40) at >>= 4;
        if (v & 2) at >>= 2;
        return at & 3;
    }

    bgRead(addr) {
        this.busRead(addr);
        const t = this.tileMode;
        if (t === 1) return this.chrData[this.tileOff + (addr & 0xFFF)];
        if (t === 2) return this.chrData[this.tileOff + ((addr & 0xFF8) | this.tileFy)];
        const map = (this.nes.ppu.ctrl & 0x20) ? this.mapB : this.mapA;
        return this.chrData[map[addr >> 10] + (addr & 0x3FF)];
    }

    sprRead(addr) {
        this.busRead(addr);
        return this.chrData[this.mapA[addr >> 10] + (addr & 0x3FF)];
    }

    // ---- savestate ----
    saveRegs() {
        return {
            prgMode: this.prgMode, chrMode: this.chrMode, prot1: this.prot1, prot2: this.prot2,
            exMode: this.exMode, ntMap: this.ntMap, fillTile: this.fillTile, fillAttr: this.fillAttr,
            prgReg: stateArray(this.prgReg), chrRegs: stateArray(this.chrRegs), chrShifted: true, chrHi: this.chrHi, lastB: this.lastB,
            mulA: this.mulA, mulB: this.mulB,
            tileMode: this.tileMode, tileOff: this.tileOff, tilePal: this.tilePal, tileFy: this.tileFy,
            splitCtl: this.splitCtl, splitScroll: this.splitScroll, splitBank: this.splitBank,
            irqCompare: this.irqCompare, irqEnabled: this.irqEnabled, irqPending: this.irqPending,
            inFrame: this.inFrame, irqCounter: this.irqCounter, lastRead: this.lastRead, lastAddr: this.lastAddr, matchCount: this.matchCount,
            audio: { p1: this.pulse1.save(), p2: this.pulse2.save(), pcm: this.pcm, pcmIrqEn: this.pcmIrqEn,
                pcmTrip: this.pcmTrip, pcmMode: this.pcmMode, apuPar: this.apuPar, frameCnt: this.frameCnt },
            timer: { count: this.tmrCount, run: this.tmrRun, flag: this.tmrFlag }, pins: { ctl: this.pinCtl, out: this.pinOut },
            exram: stateArray(this.exram), ramHi: stateArray(this.ramAll.subarray(8192))
        };
    }

    loadRegs(r) {
        this.prgMode = r.prgMode & 3; this.chrMode = r.chrMode & 3;
        this.prot1 = r.prot1 & 3; this.prot2 = r.prot2 & 3;
        this.exMode = r.exMode & 3; this.ntMap = r.ntMap & 0xFF;
        this.fillTile = r.fillTile & 0xFF; this.fillAttr = r.fillAttr & 3;
        for (let i = 0; i < 5; i++) this.prgReg[i] = (r.prgReg && r.prgReg[i]) & 0xFF;
        // older states hold the unshifted value (hi bits + byte) of the mode they were saved in
        const sh = r.chrShifted ? 0 : 3 - this.chrMode;
        for (let i = 0; i < 12; i++) this.chrRegs[i] = (((r.chrRegs && r.chrRegs[i]) & 0x3FF) << sh) & 0x3FF;
        this.chrHi = r.chrHi & 3; this.lastB = !!r.lastB;
        this.mulA = r.mulA & 0xFF; this.mulB = r.mulB & 0xFF;
        this.tileMode = (r.tileMode | 0) % 3; this.tilePal = r.tilePal & 3; this.tileFy = r.tileFy & 7;
        const off = r.tileOff | 0;
        this.tileOff = (off >= 0 && off + 4096 <= this.chrData.length) ? off & ~0x3FF : 0;
        this.splitCtl = r.splitCtl & 0xFF; this.splitScroll = r.splitScroll & 0xFF; this.splitBank = r.splitBank & 0xFF;
        this.irqCompare = r.irqCompare & 0xFF; this.irqEnabled = !!r.irqEnabled; this.irqPending = !!r.irqPending;
        this.inFrame = !!r.inFrame; this.irqCounter = r.irqCounter & 0xFF;
        const lr = typeof r.lastRead === 'number' ? r.lastRead : r.lastDetect;       // lastDetect: states of the older core
        this.lastRead = typeof lr === 'number' && isFinite(lr) ? lr : -1e9;
        this.lastAddr = typeof r.lastAddr === 'number' ? r.lastAddr : -1;
        this.matchCount = r.matchCount | 0;
        this.lineIrq = this.irqEnabled;      // the CPU saves its own IRQ line state
        const a = r.audio || {};
        this.pulse1.load(a.p1); this.pulse2.load(a.p2);
        this.pcm = a.pcm & 0xFF; this.pcmIrqEn = !!a.pcmIrqEn; this.pcmTrip = !!a.pcmTrip; this.pcmMode = a.pcmMode & 1;
        this.apuPar = a.apuPar & 1;
        const fc = a.frameCnt | 0;
        this.frameCnt = (fc >= 1 && fc <= MMC5_FRAME_CYCLES) ? fc : MMC5_FRAME_CYCLES;
        this.pinCtl = r.pins ? r.pins.ctl & 0xC3 : 0xC0; this.pinOut = r.pins ? r.pins.out & 0xC0 : 0;
        const tm = r.timer || {};
        this.tmrCount = tm.count & 0xFFFF; this.tmrRun = !!tm.run && this.tmrCount !== 0; this.tmrFlag = !!tm.flag;
        this.mixAudio();
        this.exram.fill(0);
        if (isStateArray(r.exram) && r.exram.length === 1024) this.exram.set(r.exram);
        this.ramAll.fill(0, 8192);
        if (isStateArray(r.ramHi) && r.ramHi.length === 65536 - 8192) this.ramAll.set(r.ramHi, 8192);
    }
}

// ----------------------------------------------------------------------------
// VRC6 (mappers 24 = VRC6a, 26 = VRC6b with A0/A1 swapped).  Normalised regs:
//  $8000-$8003 16 KB PRG at $8000 (4 bits) | $C000-$C003 8 KB PRG at $C000
//  (5 bits), $E000 fixed last | $D000-$D003 = R0-R3, $E000-$E003 = R4-R7 CHR
//  registers | $F000 IRQ latch (8 bit), $F001 control, $F002 acknowledge
//  (same IRQ unit as VRC4).
// Expansion audio (see "Expansion audio interface" below): $9000-$9002 pulse 1,
// $A000-$A002 pulse 2, $B000-$B002 sawtooth, $9003 halt / frequency scale.
// $B003 "PPU banking style" (NESdev wiki "VRC6"), W.PN MMDD:
//  W PRG RAM enable (off at power-on) | P 1: 2 KB banks and the mode 0/3
//  nametables take CHR A10 from the PPU address, 0: from the register's bit 0
//  | N 1: nametables from CHR ROM, 0: from CIRAM (CIRAM A10 = CHR A10) |
//  MM mirroring, DD mode.
//  Pattern tables: mode 0 = R0-R7 1 KB each; mode 1 = R0-R3 as 2 KB banks;
//  mode 2/3 = R0-R3 1 KB at $0000-$0FFF, R4 and R5 2 KB at $1000 / $1800.
//  A 2 KB bank is (R & $FE) + PPU A10 with P = 1, the 1 KB bank R twice with
//  P = 0.
//  Nametables $2000/$2400/$2800/$2C00 (e = bit 0 forced to 0, o = forced to 1):
//   P = 1, mode 0: MM 0 R6e R6o R7e R7o (CIRAM: vertical) | 1 R6e R7e R6o R7o
//          (horizontal) | 2 R6e R6e R7e R7e (single lower) | 3 R6o R7o R6o R7o
//          (single upper)
//   P = 1, mode 3: MM 0 R6e R7e R6o R7o | 1 R6e R6o R7e R7o | 2 R6o R7o R6o R7o
//          | 3 R6e R6e R7e R7e
//   mode 1 (any P): R4 R5 R6 R7;  mode 2 (any P): MM even R6 R7 R6 R7, MM odd
//          R6 R6 R7 R7 - bit 0 of the register is used as written
//   P = 0, mode 0/3: R6 R6 R7 R7 (mode 0 MM even, mode 3 MM odd), else
//          R6 R7 R6 R7 - bit 0 as written
//  With N = 0 only bit 0 of the selected bank matters (the CIRAM page).  The
//  three commercial games only use mode 0 with P = 1, N = 0.
// The nametable layout goes to the PPU as mirroring 0-3 when it is one of the
// standard CIRAM layouts, else as mapper-defined nametables (mirroring 5 with
// ntMem / ntMap, see PPU.setNametableMemory).  The header mirroring stays in
// effect until the first $B003 write.
// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------
// Expansion audio interface (optional, any mapper):
//   audioClock(cpuCycles)  advance the audio unit (called from the mapper's own
//                          cpuClock hook, i.e. once per CPU cycle, see nes.js)
//   audioOutput()          current expansion level in the APU mixer's unit
//   audioMean()            optional, for time-multiplexed outputs: the level averaged
//                          over all slots (start level after loading a state)
//                          (0..1, one APU pulse at volume 15 = ~0.149); cheap,
//                          called once per CPU cycle by APU.step()
// Mappers without audioOutput cost nothing (NES.loadROM only hooks it up when
// the method exists).
// ----------------------------------------------------------------------------
const VRC6_UNIT = 0.1488 / 15;       // mixer level per VRC6 volume step (one pulse at 15 ~ one APU pulse at 15)

class Vrc6Pulse {
    constructor() { this.reset(); }
    reset() { this.reg0 = 0; this.freq = 0; this.enabled = false; this.timer = 1; this.step = 15; this.out = 0; }
    // duty generator counts down 15..0; output = volume while step <= D (NESdev VRC6 audio)
    update() {
        this.out = !this.enabled ? 0 :
            (((this.reg0 & 0x80) || this.step <= ((this.reg0 >> 4) & 7)) ? this.reg0 & 15 : 0);
    }
    write(r, v) {
        if (r === 0) this.reg0 = v;
        else if (r === 1) this.freq = (this.freq & 0xF00) | v;
        else {
            this.freq = (this.freq & 0xFF) | ((v & 15) << 8);
            const e = (v & 0x80) !== 0;
            if (e && !this.enabled) this.timer = this.freq + 1;
            if (!e) this.step = 15;      // E=0: generator reset to its start (step 15) and halted
            this.enabled = e;
        }
        this.update();
    }
    clock(n, shift) {
        if (!this.enabled) return;
        let t = this.timer;
        if (n < t) { this.timer = t - n; return; }
        while (n >= t) { n -= t; t = (this.freq >> shift) + 1; this.step = (this.step - 1) & 15; }
        this.timer = t - n;
        this.update();
    }
    save() { return { reg0: this.reg0, freq: this.freq, enabled: this.enabled, timer: this.timer, step: this.step }; }
    load(s) {
        s = s || {};
        this.reg0 = s.reg0 & 0xFF; this.freq = s.freq & 0xFFF; this.enabled = !!s.enabled;
        this.timer = Math.max(1, s.timer & 0x1FFF || 1); this.step = s.step === undefined ? 15 : s.step & 15;
        this.update();
    }
}

class Vrc6Saw {
    constructor() { this.reset(); }
    reset() { this.rate = 0; this.freq = 0; this.enabled = false; this.timer = 1; this.k = 0; this.acc = 0; this.out = 0; }
    write(r, v) {
        if (r === 0) this.rate = v & 0x3F;
        else if (r === 1) this.freq = (this.freq & 0xF00) | v;
        else {
            this.freq = (this.freq & 0xFF) | ((v & 15) << 8);
            const e = (v & 0x80) !== 0;
            if (!e) { this.k = 0; this.acc = 0; this.out = 0; }   // E=0 forces the accumulator to 0; the divider keeps running
            this.enabled = e;
        }
    }
    clock(n, shift) {
        let t = this.timer;
        if (n < t) { this.timer = t - n; return; }
        while (n >= t) {
            n -= t; t = (this.freq >> shift) + 1;
            if (!this.enabled) continue;
            // 14 clocks per cycle: the accumulator adds the rate on every second clock
            // (clocks 2,4,..,12) and is cleared on the 14th
            if (++this.k === 14) { this.k = 0; this.acc = 0; }
            else if ((this.k & 1) === 0) this.acc = (this.acc + this.rate) & 0xFF;
        }
        this.timer = t - n;
        this.out = this.acc >> 3;
    }
    save() { return { rate: this.rate, freq: this.freq, enabled: this.enabled, timer: this.timer, k: this.k, acc: this.acc }; }
    load(s) {
        s = s || {};
        this.rate = s.rate & 0x3F; this.freq = s.freq & 0xFFF; this.enabled = !!s.enabled;
        this.timer = Math.max(1, s.timer & 0x1FFF || 1); this.k = (s.k | 0) % 14; this.acc = s.acc & 0xFF;
        this.out = this.enabled ? this.acc >> 3 : 0;
    }
}
class MapperVRC6 extends Mapper {
    constructor(nes, id, swap) {
        super(nes);
        this.id = id;
        this.swapAddr = swap;
        this.prg16 = 0; this.prg8 = 0;
        this.chrReg = new Uint8Array(8);
        this.b003 = 0;
        this.irq = new VrcIrq(this);
        this.pulse1 = new Vrc6Pulse(); this.pulse2 = new Vrc6Pulse(); this.saw = new Vrc6Saw();
        this.audioHalt = 0; this.audioShift = 0; this.level = 0;
        this.ntMem = null;              // [CIRAM 4 KB | CHR], see PPU.setNametableMemory
        this.ntMap = new Int32Array(4);
        this.ntReadOnly = 0;
        this.ntSet = false;             // $B003 written: the nametable layout follows the registers
    }

    // The CHR lives behind 4 KB of CIRAM in one array so that nametables can
    // point into it; chrData / chrMap keep addressing the CHR part alone.
    load(prgRom, chrRom, mirroring, fourScreen) {
        const hasChr = !!(chrRom && chrRom.length > 0);
        const chrLen = hasChr ? Math.ceil(chrRom.length / 1024) * 1024 : 8192;
        this.ntMem = new Uint8Array(4096 + chrLen);
        const view = this.ntMem.subarray(4096);
        if (hasChr) view.set(chrRom); else this.chrRam = view;
        super.load(prgRom, hasChr ? view : null, mirroring, fourScreen);
    }

    reset() {
        this.prg16 = 0; this.prg8 = 0;
        this.chrReg.fill(0);
        this.b003 = 0;
        this.ntSet = false;
        this.prgRamEnabled = false;
        this.irq.reset();
        this.irq.setLine(false);
        this.pulse1.reset(); this.pulse2.reset(); this.saw.reset();
        this.audioHalt = 0; this.audioShift = 0; this.level = 0;
    }

    updateBanks() {
        this.setPrg16(0, this.prg16);
        this.setPrg8(2, this.prg8);
        this.setPrg8(3, this.prgBanks8 - 1);
        const r = this.chrReg, b = this.b003, mode = b & 3, p = (b & 0x20) !== 0;
        const set2 = (slot, v) => { this.setChr1(slot, p ? v & 0xFE : v); this.setChr1(slot + 1, p ? v | 1 : v); };
        if (mode === 0) {
            for (let i = 0; i < 8; i++) this.setChr1(i, r[i]);
        } else if (mode === 1) {
            for (let i = 0; i < 4; i++) set2(2 * i, r[i]);
        } else {
            for (let i = 0; i < 4; i++) this.setChr1(i, r[i]);
            set2(4, r[4]); set2(6, r[5]);
        }
        this.updateNametables();
    }

    // Nametable layout from $B003 and R4-R7 (table in the header comment)
    updateNametables() {
        if (!this.ntSet || this.fourScreen) return;
        const r = this.chrReg, b = this.b003, mode = b & 3, mm = (b >> 2) & 3, p = (b & 0x20) !== 0;
        const E = 0x100, O = 0x200;                       // force bit 0 to 0 / 1
        let sel;                                           // register index (+ E / O) per nametable
        if (mode === 1) sel = [4, 5, 6, 7];
        else if (mode === 2) sel = (mm & 1) ? [6, 6, 7, 7] : [6, 7, 6, 7];
        else if (!p) sel = ((mode === 0) === ((mm & 1) === 0)) ? [6, 6, 7, 7] : [6, 7, 6, 7];
        else {
            const k = mode === 0 ? mm : [1, 0, 3, 2][mm];  // mode 3 = mode 0 with the layouts swapped
            sel = [[6 | E, 6 | O, 7 | E, 7 | O], [6 | E, 7 | E, 6 | O, 7 | O],
                [6 | E, 6 | E, 7 | E, 7 | E], [6 | O, 7 | O, 6 | O, 7 | O]][k];
        }
        const bank = [0, 0, 0, 0];
        for (let i = 0; i < 4; i++) {
            const s = sel[i];
            let v = r[s & 7];
            if (s & E) v &= 0xFE; else if (s & O) v |= 1;
            bank[i] = v;
        }
        const rom = (b & 0x10) !== 0;
        if (!rom) {
            const pg = (bank[0] & 1) | ((bank[1] & 1) << 1) | ((bank[2] & 1) << 2) | ((bank[3] & 1) << 3);
            const std = pg === 0x0A ? 1 : pg === 0x0C ? 0 : pg === 0x00 ? 2 : pg === 0x0F ? 3 : -1;
            if (std >= 0) this.mirroring = std;
            else {
                for (let i = 0; i < 4; i++) this.ntMap[i] = (bank[i] & 1) << 10;
                this.ntReadOnly = 0;
                this.mirroring = 5;
            }
        } else {
            for (let i = 0; i < 4; i++) this.ntMap[i] = 4096 + ((bank[i] % this.chrBanks1) << 10);
            this.ntReadOnly = this.chrWritable ? 0 : 15;
            this.mirroring = 5;
        }
        if (this.nes && this.nes.ppu && this.nes.ppu.nametablesChanged) this.nes.ppu.nametablesChanged();
    }

    // ---- expansion audio ----
    audioOutput() { return this.level; }

    mixAudio() { this.level = (this.pulse1.out + this.pulse2.out + this.saw.out) * VRC6_UNIT; }

    audioClock(n) {
        if (this.audioHalt) return;
        const sh = this.audioShift;
        this.pulse1.clock(n, sh); this.pulse2.clock(n, sh); this.saw.clock(n, sh);
        this.mixAudio();
    }

    writeRegister(addr, val) {
        let idx = addr & 3;
        if (this.swapAddr) idx = ((idx & 1) << 1) | (idx >> 1);
        switch ((addr >> 12) & 7) {
            case 0: this.prg16 = val & 0x0F; this.updateBanks(); break;
            case 4: this.prg8 = val & 0x1F; this.updateBanks(); break;
            case 1:
                if (idx === 3) {            // $9003: bit 0 halt, bit 1 frequency x16, bit 2 x256
                    this.audioHalt = val & 1;
                    this.audioShift = (val & 4) ? 8 : (val & 2) ? 4 : 0;
                } else { this.pulse1.write(idx, val); this.mixAudio(); }
                break;
            case 2:
                if (idx !== 3) { this.pulse2.write(idx, val); this.mixAudio(); }
                break;
            case 3:
                if (idx === 3) {
                    this.b003 = val;
                    this.prgRamEnabled = (val & 0x80) !== 0;
                    this.ntSet = true;
                    this.updateBanks();
                } else { this.saw.write(idx, val); this.mixAudio(); }
                break;
            case 5: this.chrReg[idx] = val; this.updateBanks(); break;
            case 6: this.chrReg[4 + idx] = val; this.updateBanks(); break;
            case 7:
                if (idx === 0) this.irq.latch = val;
                else if (idx === 1) this.irq.writeControl(val);
                else if (idx === 2) this.irq.acknowledge();
                break;
        }
    }

    cpuClock(cycles) { this.irq.clock(cycles); this.audioClock(cycles); }

    saveRegs() {
        return { prg16: this.prg16, prg8: this.prg8, chrReg: stateArray(this.chrReg),
            b003: this.b003, ntSet: this.ntSet, irq: this.irq.save(),
            audio: { halt: this.audioHalt, shift: this.audioShift,
                p1: this.pulse1.save(), p2: this.pulse2.save(), saw: this.saw.save() } };
    }

    loadRegs(r) {
        this.prg16 = r.prg16 & 0x0F; this.prg8 = r.prg8 & 0x1F;
        for (let i = 0; i < 8; i++) this.chrReg[i] = (r.chrReg && r.chrReg[i]) & 0xFF;
        this.b003 = r.b003 & 0xFF;
        this.ntSet = !!r.ntSet;          // older states: keep the saved mirroring until the next $B003 write
        if (!this.ntSet && this.mirroring === 5) this.mirroring = 0;
        this.prgRamEnabled = (this.b003 & 0x80) !== 0;
        this.irq.load(r.irq);
        const a = r.audio || {};         // states from before expansion audio have no `audio`
        this.audioHalt = a.halt ? 1 : 0;
        this.audioShift = (a.shift === 4 || a.shift === 8) ? a.shift : 0;
        this.pulse1.load(a.p1); this.pulse2.load(a.p2); this.saw.load(a.saw);
        this.mixAudio();
    }
}
class Mapper24 extends MapperVRC6 { constructor(nes) { super(nes, 24, false); } }
class Mapper26 extends MapperVRC6 { constructor(nes) { super(nes, 26, true); } }

// ----------------------------------------------------------------------------
// Mapper 69 - Sunsoft FME-7 / 5A / 5B (Batman: Return of the Joker, Gimmick!).
// $8000-$9FFF command (low nibble), $A000-$BFFF parameter:
//  0-7 CHR 1 KB banks | 8 $6000-$7FFF: bits0-5 bank, bit6 1=RAM 0=ROM,
//  bit7 RAM enable (RAM selected but disabled reads open bus -> 0 here) |
//  9/A/B 8 KB PRG at $8000/$A000/$C000 (6 bits), $E000 fixed last |
//  C mirroring (0 V, 1 H, 2 single lower, 3 single upper) |
//  D IRQ control: bit0 IRQ enable, bit7 counter enable; any write acknowledges |
//  E/F counter low/high byte.
// IRQ: 16-bit counter decrements every CPU cycle while counter-enable is set;
// the IRQ asserts when it wraps $0000 -> $FFFF (if IRQ enabled) and stays
// until acknowledged.
// Sunsoft 5B audio (YM2149-style PSG): $C000-$DFFF write = register select (the
// high nibble must be 0 for data writes to take effect), $E000-$FFFF write =
// data.  Registers: 0/1 2/3 4/5 tone period lo / hi (12 bit) of channels A-C |
// 6 noise period (5 bit) | 7 mixer (bit n: tone n off, bit n+3: noise n off) |
// 8-A volume (low 4 bits).  Tone: the prescaler ticks every 16 CPU cycles, a
// channel toggles every `period` ticks (period 0 = 1), i.e. f = CPU/(32*P).
// Noise: 17-bit LFSR (feedback bit0 ^ bit3), shifted every 2*period ticks.  A
// channel outputs when (tone or tone-off) and (noise or noise-off); volume via
// a 5-bit logarithmic DAC (1.5 dB per level, levels 0/1 silent); the 4-bit volume
// V is level 2V+1 (3 dB per step, V=0 silent).
// Envelope: regs B/C = 16-bit period (one of 32 steps every 16*P CPU cycles, P=0 as 1),
// reg D = shape (bit3 continue, bit2 attack, bit1 alternate, bit0 hold), written =
// restart; a channel volume register with bit 4 set uses the 5-bit envelope level.
// ----------------------------------------------------------------------------
// 5-bit DAC level -> mixer unit: 1.5 dB (2^(-1/4)) per step, levels 0 and 1 silent (NESdev).
// Fixed volume V (4 bit) is DAC level 2V+1 (V=0 -> silent), i.e. 3 dB per volume step.
const S5B_LVL = new Float64Array(32);
for (let i = 2; i < 32; i++) S5B_LVL[i] = 0.1488 * Math.pow(2, -(31 - i) / 4);   // top step ~ one APU pulse at 15

class Sunsoft5BAudio {
    constructor() { this.reset(); }
    reset() {
        this.sel = 0;
        this.regs = new Uint8Array(16);
        this.div = 0;
        this.cnt = [1, 1, 1];
        this.phase = [0, 0, 0];
        this.noiseCnt = 1;
        this.lfsr = 1;
        this.level = 0;
        // envelope: envCnt = prescaler ticks until the next step, envStep 31..0, envLevel = envStep ^ envAttack
        this.envCnt = 1; this.envStep = 0; this.envAttack = 0; this.envHold = 1; this.envAlt = 0; this.envHolding = 1;
    }
    envRestart() {                       // write to $0D
        const s = this.regs[13];
        this.envAttack = (s & 4) ? 31 : 0;
        if (s & 8) { this.envHold = s & 1; this.envAlt = s & 2; }
        else { this.envHold = 1; this.envAlt = this.envAttack ? 1 : 0; }
        this.envStep = 31; this.envHolding = 0;
        this.envCnt = (this.regs[11] | (this.regs[12] << 8)) || 1;
    }
    envAdvance() {
        if (this.envHolding) return;
        if (--this.envStep < 0) {
            if (this.envHold) { if (this.envAlt) this.envAttack ^= 31; this.envHolding = 1; this.envStep = 0; }
            else { if (this.envAlt) this.envAttack ^= 31; this.envStep = 31; }
        }
    }
    write(addr, val) {
        if (addr < 0xE000) { this.sel = val; return; }
        if (this.sel & 0xF0) return;
        const r = this.sel & 15;
        this.regs[r] = val;
        if (r === 13) this.envRestart();
        this.mix();
    }
    mix() {
        const g = this.regs, mixer = g[7];
        const noise = this.lfsr & 1;
        let sum = 0;
        for (let c = 0; c < 3; c++) {
            const tone = this.phase[c] | ((mixer >> c) & 1);
            const nz = noise | ((mixer >> (c + 3)) & 1);
            if (tone & nz) {
                const v = g[8 + c];
                sum += S5B_LVL[(v & 16) ? this.envStep ^ this.envAttack : (v & 15) ? ((v & 15) << 1) | 1 : 0];
            }
        }
        this.level = sum;
    }
    clock(n) {
        const d = this.div + n;
        let ticks = d >> 4;
        this.div = d & 15;
        if (ticks === 0) return;
        const g = this.regs;
        for (let c = 0; c < 3; c++) {
            const p = (g[c * 2] | ((g[c * 2 + 1] & 15) << 8)) || 1;
            let t = this.cnt[c] - ticks;
            while (t <= 0) { t += p; this.phase[c] ^= 1; }
            this.cnt[c] = t;
        }
        const np = ((g[6] & 31) || 1) * 2;
        let t = this.noiseCnt - ticks;
        while (t <= 0) {
            t += np;
            this.lfsr = (this.lfsr >> 1) | (((this.lfsr ^ (this.lfsr >> 3)) & 1) << 16);
        }
        this.noiseCnt = t;
        const ep = (g[11] | (g[12] << 8)) || 1;      // envelope step every `period` prescaler ticks (16*P CPU cycles)
        t = this.envCnt - ticks;
        while (t <= 0) { t += ep; this.envAdvance(); }
        this.envCnt = t;
        this.mix();
    }
    save() {
        return { sel: this.sel, regs: stateArray(this.regs), div: this.div, cnt: this.cnt.slice(),
            phase: this.phase.slice(), noiseCnt: this.noiseCnt, lfsr: this.lfsr,
            env: { cnt: this.envCnt, step: this.envStep, attack: this.envAttack, hold: this.envHold, alt: this.envAlt, holding: this.envHolding } };
    }
    load(s) {
        this.reset();
        if (!s) return;
        this.sel = s.sel & 0xFF;
        for (let i = 0; i < 16; i++) this.regs[i] = (s.regs && s.regs[i]) & 0xFF;
        this.div = s.div & 15;
        for (let c = 0; c < 3; c++) {
            this.cnt[c] = Math.max(1, (s.cnt && s.cnt[c]) & 0xFFF || 1);
            this.phase[c] = (s.phase && s.phase[c]) & 1;
        }
        this.noiseCnt = Math.max(1, s.noiseCnt & 0x3F || 1);
        this.lfsr = (s.lfsr & 0x1FFFF) || 1;
        const e = s.env;                     // absent in states from before the envelope: stays at reset defaults
        if (e) {
            this.envCnt = Math.max(1, e.cnt & 0x1FFFF || 1); this.envStep = e.step & 31; this.envAttack = e.attack ? 31 : 0;
            this.envHold = e.hold ? 1 : 0; this.envAlt = e.alt ? 1 : 0; this.envHolding = e.holding ? 1 : 0;
        }
        this.mix();
    }
}

class Mapper69 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 69;
        this.command = 0;
        this.chrReg = new Uint8Array(8);
        this.prgReg = new Uint8Array(3);
        this.lowReg = 0;
        this.irqCtl = 0;
        this.irqCounter = 0;
        this.audio = new Sunsoft5BAudio();
    }

    audioOutput() { return this.audio.level; }
    audioClock(n) { this.audio.clock(n); }

    reset() {
        this.audio.reset();
        this.command = 0;
        this.chrReg.fill(0);
        this.prgReg.fill(0);
        this.lowReg = 0;
        this.irqCtl = 0;
        this.irqCounter = 0;
        if (this.nes && this.nes.cpu) this.nes.cpu.setIRQ(IRQ_MAPPER, false);
    }

    updateBanks() {
        for (let i = 0; i < 8; i++) this.setChr1(i, this.chrReg[i]);
        for (let i = 0; i < 3; i++) this.setPrg8(i, this.prgReg[i]);
        this.setPrg8(3, this.prgBanks8 - 1);
    }

    cpuRead(addr) {
        if (addr >= 0x8000) return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
        if (addr >= 0x6000) {
            if (this.lowReg & 0x40) return (this.lowReg & 0x80) ? this.prgRam[addr - 0x6000] : 0;
            return this.prgRom[(((this.lowReg & 0x3F) % this.prgBanks8) << 13) + (addr & 0x1FFF)];
        }
        return 0;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x8000) this.writeRegister(addr, val);
        else if (addr >= 0x6000 && (this.lowReg & 0xC0) === 0xC0) this.prgRam[addr - 0x6000] = val;
    }

    writeRegister(addr, val) {
        if (addr < 0xA000) { this.command = val & 0x0F; return; }
        if (addr >= 0xC000) { this.audio.write(addr, val); return; }
        const c = this.command;
        if (c < 8) { this.chrReg[c] = val; this.updateBanks(); }
        else if (c === 8) this.lowReg = val;
        else if (c < 12) { this.prgReg[c - 9] = val & 0x3F; this.updateBanks(); }
        else if (c === 12) { if (!this.fourScreen) this.mirroring = [1, 0, 2, 3][val & 3]; }
        else if (c === 13) {
            this.irqCtl = val & 0x81;
            this.nes.cpu.setIRQ(IRQ_MAPPER, false);
        }
        else if (c === 14) this.irqCounter = (this.irqCounter & 0xFF00) | val;
        else this.irqCounter = (this.irqCounter & 0x00FF) | (val << 8);
    }

    cpuClock(cycles) {
        this.audio.clock(cycles);
        if (!(this.irqCtl & 0x80)) return;
        const old = this.irqCounter;
        this.irqCounter = (old - cycles) & 0xFFFF;
        if (cycles > old && (this.irqCtl & 1)) this.nes.cpu.setIRQ(IRQ_MAPPER, true);
    }

    saveRegs() {
        return { command: this.command, chrReg: stateArray(this.chrReg), prgReg: stateArray(this.prgReg),
            lowReg: this.lowReg, irqCtl: this.irqCtl, irqCounter: this.irqCounter, audio: this.audio.save() };
    }

    loadRegs(r) {
        this.command = r.command & 0x0F;
        for (let i = 0; i < 8; i++) this.chrReg[i] = (r.chrReg && r.chrReg[i]) & 0xFF;
        for (let i = 0; i < 3; i++) this.prgReg[i] = (r.prgReg && r.prgReg[i]) & 0x3F;
        this.lowReg = r.lowReg & 0xFF;
        this.irqCtl = r.irqCtl & 0x81;
        this.irqCounter = r.irqCounter & 0xFFFF;
        this.audio.load(r.audio);            // absent in states from before 5B audio
    }
}

// ============================================================================
// BEGIN block: Namco 129/163 (mapper 19) and Konami VRC7 (mapper 85), each with
// its expansion audio.  Self-contained; uses only Mapper, VrcIrq, IRQ_MAPPER and
// the optional hooks cpuClock / audioClock / audioOutput (see "Expansion audio
// interface" above) plus two hooks added for N163:
//   readLow(addr)  reads of $4020-$5FFF (NES.cpuRead; -1 = open bus)
//   ntMem / ntMap / ntReadOnly with mirroring === 5: mapper-defined nametables
//                     (PPU.setNametableMemory, called by NES.loadROM)
// ============================================================================

// ----------------------------------------------------------------------------
// Mapper 19 - Namco 129/163 (NESdev wiki "INES Mapper 019", "Namco 163 audio").
//  $4800-$4FFF  sound RAM data port (128 bytes; read/write, see N163 audio)
//  $5000-$57FF  IRQ counter bits 0-7 (r/w)   $5800-$5FFF bits 8-14 + bit 7 enable
//               (write; a read returns bit 7 = 0: pin 22 is grounded on all
//               commercial boards).  Writes to either acknowledge the IRQ.
//  $8000-$BFFF  1 KB CHR banks for PPU $0000-$1FFF (one register per $800)
//  $C000-$DFFF  nametable banks for $2000/$2400/$2800/$2C00 (one per $800)
//  $E000-$E7FF  bits 0-5 8 KB PRG at $8000, bit 6 sound disable
//  $E800-$EFFF  bits 0-5 8 KB PRG at $A000, bit 6 / bit 7: CHR values $E0-$FF
//               at $0000-$0FFF / $1000-$1FFF use CIRAM (0) or CHR (1)
//  $F000-$F7FF  bits 0-5 8 KB PRG at $C000;  $E000-$FFFF fixed to the last bank
//  $F800-$FFFF  PRG-RAM write protect (writes allowed only when the high nibble
//               is %0100, bits 0-3 protect $6000/$6800/$7000/$7800) and the
//               sound RAM address port (bits 0-6 address, bit 7 auto-increment)
// Bank values $00-$DF always select CHR; nametable values $E0-$FF select CIRAM
// page (value & 1), pattern values $E0-$FF per $E800.  CHR-ROM nametables are
// read-only.  IRQ: 15-bit up-counter, +1 per CPU cycle while enabled; on
// reaching $7FFF the IRQ asserts and the counter stops (writing $7FFF does not
// assert).  The counter is advanced by the cpuClock hook once per CPU cycle,
// so a read of $5000/$5800 sees the count of the read cycle itself.
// Battery: the 128-byte internal RAM is exposed as `batteryExtra` (saved after
// the 8 KB PRG RAM by the front end); 8 KB PRG RAM is always present.
// ----------------------------------------------------------------------------

// N163 audio.  Channel n (1-8) uses sound RAM $40+8*(n-1) .. +7:
//  +0 freq bits 0-7, +1 phase 0-7, +2 freq 8-15, +3 phase 8-15, +4 bits 0-1 freq
//  16-17 / bits 2-7 L (length = 256 - 4*L samples), +5 phase 16-23, +6 wave start
//  (in 4-bit samples), +7 bits 0-3 volume; $7F bits 4-6 = C: channels 8..8-C on.
// Samples: 4 bits, low nibble first.  One channel is updated every 15 CPU cycles
// (8, 7, ... 8-C, 8, ...): phase = (phase + freq) mod (length << 16);
// out = (sample[((phase >> 16) + start) & $FF] - 8) * volume, held until the
// channel's next update, so f = CPU * freq / (15 * 65536 * length * channels).
// Output: time-multiplexed like the chip - the DAC carries the channel that was
// updated last for the 15 cycles until the next one.  After the low-pass this is
// the average of the enabled channels; the switching itself is audible as a whine
// with 7 and 8 channels (17.0 / 14.9 kHz), as on the real boards.  Level: the
// wiki gives the loudest 1-channel N163 square (samples 0/15, volume 15, i.e.
// 225 steps peak-to-peak) relative to the loudest APU square per game;
// submappers 3/4/5 = 11-13 / 16-17 / 18-19.5 dB (midpoints used), 2 = no
// sound; 0/1 (unspecified) use 12 dB, the quietest documented class (also the
// least prone to clipping in the front end's 2x output gain).
const N163_DB_BY_SUBMAPPER = [12.0, 12.0, null, 12.0, 16.5, 18.75];
const APU_SQUARE_LEVEL = 95.88 / (8128 / 15 + 100);   // loudest APU square in the mixer unit (~0.149)

class Namco163Audio {
    constructor() {
        this.ram = new Uint8Array(128);
        this.out = new Int16Array(8);
        this.unit = 0;
        this.reset();
    }

    // Registers only; the RAM keeps its contents (battery / power-on garbage).
    reset() {
        this.addr = 0; this.autoInc = false;
        this.disabled = false;
        this.cur = 7;           // channel updated next (7 = channel 8 at $78)
        this.slot = 7;          // channel on the DAC
        this.div = 15;          // CPU cycles until that update
        this.out.fill(0);
        this.level = 0;
    }

    setDb(db) { this.unit = db === null ? 0 : APU_SQUARE_LEVEL * Math.pow(10, db / 20) / 225; }

    setAddr(v) { this.addr = v & 0x7F; this.autoInc = (v & 0x80) !== 0; }

    // Auto-increment stops at $7F (no wrap, per the wiki).
    read() {
        const v = this.ram[this.addr];
        if (this.autoInc && this.addr < 0x7F) this.addr++;
        return v;
    }

    write(v) {
        this.ram[this.addr] = v;
        if (this.autoInc && this.addr < 0x7F) this.addr++;
    }

    setDisabled(off) {
        this.disabled = off;
        if (off) this.level = 0; else this.mix();
    }

    mix() {
        this.level = this.disabled ? 0 : this.out[this.slot] * this.unit;
    }

    // Average of the DAC level over all enabled channels
    mean() {
        const count = ((this.ram[0x7F] >> 4) & 7) + 1;
        let sum = 0;
        for (let c = 8 - count; c < 8; c++) sum += this.out[c];
        return this.disabled ? 0 : sum * this.unit / count;
    }

    updateChannel() {
        const r = this.ram, c = this.cur, b = 0x40 + c * 8;
        const freq = r[b] | (r[b + 2] << 8) | ((r[b + 4] & 3) << 16);
        const len = (64 - (r[b + 4] >> 2)) << 2;
        const phase = ((r[b + 1] | (r[b + 3] << 8) | (r[b + 5] << 16)) + freq) % (len << 16);
        r[b + 1] = phase & 0xFF; r[b + 3] = (phase >> 8) & 0xFF; r[b + 5] = phase >> 16;
        const pos = ((phase >> 16) + r[b + 6]) & 0xFF;
        const s = (r[pos >> 1] >> ((pos & 1) << 2)) & 15;
        this.out[c] = (s - 8) * (r[b + 7] & 15);
        const count = ((r[0x7F] >> 4) & 7) + 1;
        this.cur = c > 8 - count ? c - 1 : 7;
        this.slot = c;
        this.mix();
    }

    clock(n) {
        if (this.disabled) return;
        let d = this.div - n;
        while (d <= 0) { this.updateChannel(); d += 15; }
        this.div = d;
    }

    save() {
        return { addr: this.addr, autoInc: this.autoInc, cur: this.cur, slot: this.slot, div: this.div, out: stateArray(this.out) };
    }

    load(s) {
        s = s || {};
        this.addr = s.addr & 0x7F; this.autoInc = !!s.autoInc;
        this.cur = s.cur >= 0 && s.cur < 8 ? s.cur | 0 : 7;
        this.slot = s.slot >= 0 && s.slot < 8 ? s.slot | 0 : 7;
        this.div = s.div >= 1 && s.div <= 15 ? s.div | 0 : 15;
        for (let i = 0; i < 8; i++) this.out[i] = (s.out && s.out[i]) | 0;
    }
}

class Mapper19 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 19;
        this.submapper = 0;
        this.prgReg = new Uint8Array(3);
        this.chrReg = new Uint8Array(8);
        this.ntReg = new Uint8Array(4);
        this.e800 = 0;
        this.wp = 0;
        this.irqCounter = 0; this.irqEnabled = false;
        this.audio = new Namco163Audio();
        this.ntMem = null;                    // [CIRAM 4 KB | CHR ROM or CHR RAM], see PPU.setNametableMemory
        this.ntMap = new Int32Array(4);
        this.ntReadOnly = 0;
        this.chrSlotWritable = 0;             // bit n: pattern slot n is CIRAM or CHR RAM
        this.chrIsRam = false;
    }

    get batteryExtra() { return this.battery ? this.audio.ram : null; }

    load(prgRom, chrRom, mirroring, fourScreen) {
        const hasChr = !!(chrRom && chrRom.length > 0);
        const chrLen = hasChr ? Math.ceil(chrRom.length / 1024) * 1024 : 8192;
        this.ntMem = new Uint8Array(4096 + chrLen);
        const view = this.ntMem.subarray(4096);
        if (hasChr) view.set(chrRom); else this.chrRam = view;
        this.chrIsRam = !hasChr;
        const db = N163_DB_BY_SUBMAPPER[this.submapper];
        this.audio.setDb(db === undefined ? N163_DB_BY_SUBMAPPER[0] : db);
        super.load(prgRom, hasChr ? view : null, 5, false);
        this.chrData = this.ntMem;            // chrMap offsets index ntMem (CIRAM can be a pattern table)
    }

    reset() {
        this.prgReg.fill(0); this.chrReg.fill(0); this.ntReg.fill(0);
        this.e800 = 0; this.wp = 0;
        this.irqCounter = 0; this.irqEnabled = false;
        if (this.nes && this.nes.cpu) this.nes.cpu.setIRQ(IRQ_MAPPER, false);
        this.audio.reset();
        this.mirroring = 5;
    }

    updateBanks() {
        for (let i = 0; i < 3; i++) this.setPrg8(i, this.prgReg[i]);
        this.setPrg8(3, this.prgBanks8 - 1);
        const n = this.chrBanks1;
        let w = 0;
        for (let i = 0; i < 8; i++) {
            const v = this.chrReg[i];
            if (v >= 0xE0 && ((this.e800 >> (6 + (i >> 2))) & 1) === 0) { this.chrMap[i] = (v & 1) << 10; w |= 1 << i; }
            else { this.chrMap[i] = 4096 + ((v % n) << 10); if (this.chrIsRam) w |= 1 << i; }
        }
        this.chrSlotWritable = w;
        let ro = 0;
        for (let i = 0; i < 4; i++) {
            const v = this.ntReg[i];
            if (v >= 0xE0) this.ntMap[i] = (v & 1) << 10;
            else { this.ntMap[i] = 4096 + ((v % n) << 10); if (!this.chrIsRam) ro |= 1 << i; }
        }
        this.ntReadOnly = ro;
        this.mirroring = 5;
        if (this.nes && this.nes.ppu) this.nes.ppu.nametablesChanged();
    }

    ppuWrite(addr, val) {
        addr &= 0x1FFF;
        const s = addr >> 10;
        if ((this.chrSlotWritable >> s) & 1) this.chrData[this.chrMap[s] + (addr & 0x3FF)] = val;
    }

    readLow(addr) {
        if (addr < 0x4800) return -1;
        if (addr < 0x5000) return this.audio.read();
        if (addr < 0x5800) return this.irqCounter & 0xFF;
        return this.irqCounter >> 8;                // bit 7: pin 22 (grounded) -> 0
    }

    cpuWrite(addr, val) {
        if (addr >= 0x8000) this.writeRegister(addr, val);
        else if (addr >= 0x6000) {
            const wp = this.wp;
            if ((wp & 0xF0) === 0x40 && ((wp >> ((addr - 0x6000) >> 11)) & 1) === 0) this.prgRam[addr - 0x6000] = val;
        } else if (addr >= 0x4800) {
            if (addr < 0x5000) { this.audio.write(val); return; }
            if (addr < 0x5800) this.irqCounter = (this.irqCounter & 0x7F00) | val;
            else { this.irqCounter = (this.irqCounter & 0xFF) | ((val & 0x7F) << 8); this.irqEnabled = (val & 0x80) !== 0; }
            this.nes.cpu.setIRQ(IRQ_MAPPER, false);
        }
    }

    writeRegister(addr, val) {
        if (addr < 0xC000) { this.chrReg[(addr - 0x8000) >> 11] = val; this.updateBanks(); }
        else if (addr < 0xE000) { this.ntReg[(addr - 0xC000) >> 11] = val; this.updateBanks(); }
        else if (addr < 0xE800) { this.prgReg[0] = val & 0x3F; this.audio.setDisabled((val & 0x40) !== 0); this.updateBanks(); }
        else if (addr < 0xF000) { this.prgReg[1] = val & 0x3F; this.e800 = val & 0xC0; this.updateBanks(); }
        else if (addr < 0xF800) { this.prgReg[2] = val & 0x3F; this.updateBanks(); }
        else { this.wp = val; this.audio.setAddr(val); }
    }

    cpuClock(cycles) {
        if (this.irqEnabled && this.irqCounter < 0x7FFF) {
            const c = this.irqCounter + cycles;
            if (c >= 0x7FFF) { this.irqCounter = 0x7FFF; this.nes.cpu.setIRQ(IRQ_MAPPER, true); }
            else this.irqCounter = c;
        }
        this.audio.clock(cycles);
    }

    audioClock(n) { this.audio.clock(n); }
    audioOutput() { return this.audio.level; }
    audioMean() { return this.audio.mean(); }

    saveRegs() {
        return { prgReg: stateArray(this.prgReg), chrReg: stateArray(this.chrReg), ntReg: stateArray(this.ntReg),
            e800: this.e800, wp: this.wp, irqCounter: this.irqCounter, irqEnabled: this.irqEnabled,
            soundOff: this.audio.disabled, soundRam: stateArray(this.audio.ram), audio: this.audio.save() };
    }

    loadRegs(r) {
        for (let i = 0; i < 3; i++) this.prgReg[i] = (r.prgReg && r.prgReg[i]) & 0x3F;
        for (let i = 0; i < 8; i++) this.chrReg[i] = (r.chrReg && r.chrReg[i]) & 0xFF;
        for (let i = 0; i < 4; i++) this.ntReg[i] = (r.ntReg && r.ntReg[i]) & 0xFF;
        this.e800 = r.e800 & 0xC0; this.wp = r.wp & 0xFF;
        this.irqCounter = r.irqCounter & 0x7FFF; this.irqEnabled = !!r.irqEnabled;
        if (isStateArray(r.soundRam) && r.soundRam.length === 128) this.audio.ram.set(r.soundRam);
        this.audio.load(r.audio);
        this.audio.disabled = !!r.soundOff;
        this.audio.mix();
    }
}

// ----------------------------------------------------------------------------
// VRC7 audio: 6 channels of 2-operator FM, the YM2413 (OPLL) subset described
// on the NESdev wiki page "VRC7 audio".  $9010 selects a register, $9030 writes
// it:  $00-$07 custom patch (instrument 0): $00/$01 mod/car TVSK MMMM (tremolo,
// vibrato, sustained envelope, key rate scaling, multiplier), $02 mod KSL(2)
// TL(6), $03 car KSL(2) - car half-sine, mod half-sine, feedback(3), $04/$05
// AR DR, $06/$07 SL RR;  $10+c F-number bits 0-7, $20+c --ST OOOH (channel
// sustain, key, octave, F-number bit 8), $30+c instrument(4) volume(4).
// Instruments 1-15 are the fixed VRC7 patches from the wiki.  The chip makes
// one output sample per 72 clocks of its 3.58 MHz oscillator = 49716 Hz, i.e.
// one sample every 36 CPU cycles (NTSC; the oscillator is 2x the NTSC CPU
// clock, the 36 is kept on PAL).  Carrier pitch: f = 49716 * F * mul /
// 2^(19 - octave), multiplier table 1/2,1..10,10,12,12,15,15.
// This core follows the algorithm of emu2413 (Mitsutaka Okazaki, MIT licence,
// github.com/digital-sound-antiques/emu2413; its tables and envelope pattern
// were verified against real YM2413 chips, the VRC7 patch set is Nuke.YKT's
// dump), reduced to the VRC7's six melodic channels.  Per 49716 Hz sample:
//  - LFOs: vibrato phase +1 (8 steps of 1024 samples = 6.07 Hz; depth table
//    OPLL_PM indexed by the top 3 F-number bits), tremolo phase +1 (210-step
//    triangle 0..13, 64 samples per step = 3.7 Hz, in 0.375 dB units).
//  - phase generator: 19-bit phase per operator, increment
//    (((F * 2 + vibrato) * multiplier2) << octave) >> 2; 10-bit sine index =
//    phase >> 9.
//  - envelope generator: 7-bit attenuation in 0.375 dB units (127 = mute,
//    > 123 = no output), states DAMP -> ATTACK -> DECAY -> SUSTAIN and
//    RELEASE.  Rate = 4 * R + key scaling (KSR bit: octave * 2 + F bit 8,
//    else octave / 2); the upper part (R + rks / 4, at most 15) selects how
//    often the global 49716 Hz envelope counter lets the envelope move
//    (every 2^(13 - rate) samples), the low two bits one of four 8-step
//    patterns (OPLL_EG_STEP); rates 13-15 use the faster patterns of
//    decayStep / attackStep.  Attack: e -= (e >> step) + 1.  Rate 0 halts.
//    Key-on enters DAMP (rate 12) so the old note fades before the attack
//    restarts; when the carrier's damp ends both phases are reset.  AR 15
//    skips the attack.  DECAY ends at the sustain level (3 dB units); then a
//    sustained patch (EG bit) holds, a percussive one continues at RR.
//    Key-off: the carrier releases at rate 5 (channel sustain bit), else RR
//    (sustained patch), else 7; the modulator's envelope just stops.
//  - operator output: log-sin table (full or half sine) + attenuation
//    (envelope + total level + tremolo, total level = TL * 2 or volume * 8
//    plus key scale level) through the exp table, 12-bit signed.
//  - modulator feedback (out[n-1] + out[n-2]) >> (9 - FB); the carrier's
//    phase index is offset by the modulator output; channel = -carrier / 2.
//  - test register $0F: bit 0 envelope forced to 0, bit 1 LFOs reset and
//    held, bit 2 phases reset and held, bit 3 fast LFOs.
// Output: time-multiplexed like the chip.  The 72 clocks of a sample are 18
// slots of 4 clocks (2 CPU cycles); the DAC carries channels 1-3 in slots 6-8,
// channels 4-6 in slots 12-14 and 0 in the other twelve (order per Nuked-OPLL,
// made from the decapped chip).  A slot has 18 times the level of the sum, so the
// average over a sample - all that remains after the low-pass - is the sum of
// the channels.  All operators are computed at the start of the sample.
// Not modelled: the required delays between register writes, the DAC's
// resolution.
// $E000 bit 6 (handled by Mapper85): silences the audio, clears its
// registers and the tremolo LFO (the vibrato LFO keeps its phase); register
// writes are ignored while it is set.
// Mixing level (not documented on the wiki; chosen here): a full-scale single
// channel sine is +-1 APU square level, i.e. twice the peak-to-peak of the
// loudest APU square.
// ----------------------------------------------------------------------------
const VRC7_PATCHES = [
    null,
    [0x03, 0x21, 0x05, 0x06, 0xE8, 0x81, 0x42, 0x27],   // 1 Buzzy Bell
    [0x13, 0x41, 0x14, 0x0D, 0xD8, 0xF6, 0x23, 0x12],   // 2 Guitar
    [0x11, 0x11, 0x08, 0x08, 0xFA, 0xB2, 0x20, 0x12],   // 3 Wurly
    [0x31, 0x61, 0x0C, 0x07, 0xA8, 0x64, 0x61, 0x27],   // 4 Flute
    [0x32, 0x21, 0x1E, 0x06, 0xE1, 0x76, 0x01, 0x28],   // 5 Clarinet
    [0x02, 0x01, 0x06, 0x00, 0xA3, 0xE2, 0xF4, 0xF4],   // 6 Synth
    [0x21, 0x61, 0x1D, 0x07, 0x82, 0x81, 0x11, 0x07],   // 7 Trumpet
    [0x23, 0x21, 0x22, 0x17, 0xA2, 0x72, 0x01, 0x17],   // 8 Organ
    [0x35, 0x11, 0x25, 0x00, 0x40, 0x73, 0x72, 0x01],   // 9 Bells
    [0xB5, 0x01, 0x0F, 0x0F, 0xA8, 0xA5, 0x51, 0x02],   // A Vibes
    [0x17, 0xC1, 0x24, 0x07, 0xF8, 0xF8, 0x22, 0x12],   // B Vibraphone
    [0x71, 0x23, 0x11, 0x06, 0x65, 0x74, 0x18, 0x16],   // C Tutti
    [0x01, 0x02, 0xD3, 0x05, 0xC9, 0x95, 0x03, 0x02],   // D Fretless
    [0x61, 0x63, 0x0C, 0x00, 0x94, 0xC0, 0x33, 0xF6],   // E Synth Bass
    [0x21, 0x72, 0x0D, 0x00, 0xC1, 0xD5, 0x56, 0x06]    // F Sweep
];
const OPLL_ML = [1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 20, 24, 24, 30, 30];   // 2 x multiplier
// key scale level at octave 7 per F-number top nibble, in 0.5 dB (2 x the OPL dB table)
const OPLL_KL = [0, 18, 24, 27.75, 30, 32.25, 33.75, 35.25, 36, 37.5, 38.25, 39, 39.75, 40.5, 41.25, 42];
const OPLL_PM = [
    [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 1, 0, 0, 0, -1, 0], [0, 1, 2, 1, 0, -1, -2, -1], [0, 1, 3, 1, 0, -1, -3, -1],
    [0, 2, 4, 2, 0, -2, -4, -2], [0, 2, 5, 2, 0, -2, -5, -2], [0, 3, 6, 3, 0, -3, -6, -3], [0, 3, 7, 3, 0, -3, -7, -3]
];
const OPLL_EG_STEP = [
    [0, 1, 0, 1, 0, 1, 0, 1], [0, 1, 0, 1, 1, 1, 0, 1], [0, 1, 1, 1, 0, 1, 1, 1], [0, 1, 1, 1, 1, 1, 1, 1]
];
const OPLL_AM = new Uint8Array(210);          // tremolo triangle 0..13
const OPLL_EXP = new Uint16Array(256);
const OPLL_FULLSIN = new Uint16Array(1024);   // -log2(sin) in 1/256 octave; bit 15 = negative half
const OPLL_HALFSIN = new Uint16Array(1024);
const OPLL_TLL = new Uint8Array(128 * 4);     // key scale level [(octave << 4) | F >> 5][KSL], 0.375 dB units
(function () {
    let n = 0;
    for (let v = 0; v <= 12; v++) for (let k = 0; k < 8; k++) OPLL_AM[n++] = v;
    for (let k = 0; k < 3; k++) OPLL_AM[n++] = 13;
    for (let v = 12; v >= 1; v--) for (let k = 0; k < 8; k++) OPLL_AM[n++] = v;
    while (n < 210) OPLL_AM[n++] = 0;
    for (let i = 0; i < 256; i++) {
        OPLL_EXP[i] = Math.round((Math.pow(2, i / 256) - 1) * 1024);
        OPLL_FULLSIN[i] = Math.round(-Math.log2(Math.sin((i + 0.5) * Math.PI / 512)) * 256);
    }
    for (let i = 0; i < 256; i++) OPLL_FULLSIN[256 + i] = OPLL_FULLSIN[255 - i];
    for (let i = 0; i < 512; i++) {
        OPLL_FULLSIN[512 + i] = 0x8000 | OPLL_FULLSIN[i];
        OPLL_HALFSIN[i] = OPLL_FULLSIN[i];
        OPLL_HALFSIN[512 + i] = 0xFFF;
    }
    for (let block = 0; block < 8; block++) for (let f = 0; f < 16; f++) for (let kl = 1; kl < 4; kl++) {
        const tmp = Math.trunc(OPLL_KL[f] - 6 * (7 - block));
        OPLL_TLL[(((block << 4) | f) << 2) | kl] = tmp <= 0 ? 0 : Math.trunc((tmp >> (3 - kl)) / 0.375);
    }
})();
const OPLL_WAVES = [OPLL_FULLSIN, OPLL_HALFSIN];
const OPLL_EG_MUTE = 127, OPLL_EG_MAX = 123, OPLL_DAMPER_RATE = 12;
const VRC7_UNIT = APU_SQUARE_LEVEL / 2048;
const VRC7_SLOTS = new Int8Array([-1, -1, -1, -1, -1, -1, 0, 1, 2, -1, -1, -1, 3, 4, 5, -1, -1, -1]);    // channel on the DAC
const EG_ATTACK = 1, EG_DECAY = 2, EG_SUSTAIN = 3, EG_RELEASE = 4, EG_DAMP = 5;

class Vrc7Audio {
    constructor() {
        this.regs = new Uint8Array(0x40);
        // per operator (2 * channel = modulator, 2 * channel + 1 = carrier)
        this.pg = new Int32Array(12);          // 19-bit phase
        this.egState = new Uint8Array(12);
        this.egOut = new Uint8Array(12);       // attenuation 0..127
        this.key = new Uint8Array(12);
        this.out0 = new Int32Array(12); this.out1 = new Int32Array(12);    // last two outputs
        // derived from the registers and the envelope state (refresh / updateRate)
        this.egShift = new Uint8Array(12); this.egRateH = new Uint8Array(12); this.egRateL = new Uint8Array(12);
        this.tll = new Uint8Array(12);         // total level + key scale level
        this.rks = new Uint8Array(12);
        this.ml = new Uint8Array(12);
        this.ar = new Uint8Array(12); this.dr = new Uint8Array(12);
        this.sl = new Uint8Array(12); this.rr = new Uint8Array(12);
        this.flags = new Uint8Array(12);       // 1 tremolo, 2 vibrato, 4 sustained EG, 8 half-sine
        // per channel
        this.fnum = new Uint16Array(6); this.blk = new Uint8Array(6);
        this.sus = new Uint8Array(6); this.fb = new Uint8Array(6);
        this.chOut = new Int32Array(6);        // channel outputs of the current sample
        this.pmCnt = 0;                        // vibrato LFO phase (survives the $E000 reset)
        this.reset();
    }

    // Power-on / $E000 bit 6: registers, operators and the tremolo LFO cleared.
    reset() {
        this.regs.fill(0);
        this.sel = 0;
        this.test = 0;
        this.pg.fill(0); this.egState.fill(EG_RELEASE); this.egOut.fill(OPLL_EG_MUTE);
        this.key.fill(0); this.out0.fill(0); this.out1.fill(0);
        this.amCnt = 0;
        this.egCounter = 0;
        this.div = 36;                         // CPU cycles left in the current sample
        this.chOut.fill(0);
        this.level = 0;
        for (let c = 0; c < 6; c++) this.refresh(c);
    }

    // Channel parameters from the registers and its patch
    refresh(c) {
        const g = this.regs;
        const inst = g[0x30 + c] >> 4;
        const p = inst ? VRC7_PATCHES[inst] : g;
        const fnum = g[0x10 + c] | ((g[0x20 + c] & 1) << 8);
        const block = (g[0x20 + c] >> 1) & 7;
        this.fnum[c] = fnum; this.blk[c] = block;
        this.sus[c] = (g[0x20 + c] >> 5) & 1;
        this.fb[c] = p[3] & 7;
        for (let k = 0; k < 2; k++) {
            const o = 2 * c + k, b0 = p[k];
            this.ml[o] = b0 & 15;
            this.rks[o] = (b0 & 0x10) ? (block << 1) | (fnum >> 8) : block >> 1;
            this.ar[o] = p[4 + k] >> 4; this.dr[o] = p[4 + k] & 15;
            this.sl[o] = p[6 + k] >> 4; this.rr[o] = p[6 + k] & 15;
            this.flags[o] = (b0 & 0x80 ? 1 : 0) | (b0 & 0x40 ? 2 : 0) | (b0 & 0x20 ? 4 : 0) |
                ((k === 0 ? p[3] & 0x08 : p[3] & 0x10) ? 8 : 0);
            const kl = (k === 0 ? p[2] : p[3]) >> 6;
            const tl = k === 0 ? p[2] & 63 : (g[0x30 + c] & 15) << 2;
            this.tll[o] = OPLL_TLL[(((block << 4) | (fnum >> 5)) << 2) | kl] + (tl << 1);
            this.updateRate(o);
        }
    }

    // Envelope rate of the operator's current state -> counter shift and step pattern
    updateRate(o) {
        const st = this.egState[o], car = o & 1;
        let r = 0;
        if (car || this.key[o]) {                       // a keyed-off modulator's envelope stands still
            switch (st) {
                case EG_ATTACK: r = this.ar[o]; break;
                case EG_DECAY: r = this.dr[o]; break;
                case EG_SUSTAIN: r = (this.flags[o] & 4) ? 0 : this.rr[o]; break;
                case EG_RELEASE: r = (car && this.sus[o >> 1]) ? 5 : (this.flags[o] & 4) ? this.rr[o] : 7; break;
                case EG_DAMP: r = OPLL_DAMPER_RATE; break;
            }
        }
        if (r === 0) { this.egShift[o] = 0; this.egRateH[o] = 0; this.egRateL[o] = 0; return; }
        const h = Math.min(15, r + (this.rks[o] >> 2));
        this.egRateH[o] = h;
        this.egRateL[o] = this.rks[o] & 3;
        this.egShift[o] = st === EG_ATTACK ? ((h > 0 && h < 12) ? 13 - h : 0) : (h < 13 ? 13 - h : 0);
    }

    write(val) {
        const r = this.sel;
        if (r < 8) {
            this.regs[r] = val;
            for (let c = 0; c < 6; c++) if ((this.regs[0x30 + c] >> 4) === 0) this.refresh(c);
            return;
        }
        if (r === 0x0F) { this.test = val & 0x0F; return; }
        const c = r & 15;
        if (c > 5 || r < 0x10 || r > 0x35) return;     // only channels 0-5; the rhythm register does nothing
        const old = this.regs[r];
        this.regs[r] = val;
        if ((r & 0xF0) === 0x20 && ((old ^ val) & 0x10)) {
            const m = 2 * c, car = m + 1;
            if (val & 0x10) {                           // key on: fade the old note out first
                this.key[m] = 1; this.key[car] = 1;
                this.egState[m] = EG_DAMP; this.egState[car] = EG_DAMP;
            } else {                                    // key off: only the carrier releases
                this.key[m] = 0; this.key[car] = 0;
                this.egState[car] = EG_RELEASE;
            }
        }
        this.refresh(c);
    }

    startEnvelope(o) {
        if (Math.min(15, this.ar[o] + (this.rks[o] >> 2)) === 15) { this.egState[o] = EG_DECAY; this.egOut[o] = 0; }
        else this.egState[o] = EG_ATTACK;
        this.updateRate(o);
    }

    attackStep(o, cnt) {
        const tbl = OPLL_EG_STEP[this.egRateL[o]];
        switch (this.egRateH[o]) {
            case 12: return 4 - tbl[(cnt & 0xC) >> 1];
            case 13: return 3 - tbl[(cnt & 0xC) >> 1];
            case 14: return 2 - tbl[(cnt & 0xC) >> 1];
            case 0: case 15: return 0;
            default: return tbl[(cnt >> this.egShift[o]) & 7] ? 4 : 0;
        }
    }

    decayStep(o, cnt) {
        const tbl = OPLL_EG_STEP[this.egRateL[o]];
        switch (this.egRateH[o]) {
            case 0: return 0;
            case 13: return tbl[((cnt & 0xC) >> 1) | (cnt & 1)];
            case 14: return tbl[(cnt & 0xC) >> 1] + 1;
            case 15: return 2;
            default: return tbl[(cnt >> this.egShift[o]) & 7];
        }
    }

    envStep(o) {
        const st = this.egState[o], h = this.egRateH[o], cnt = this.egCounter;
        const forced = this.test & 1;
        let e = this.egOut[o];
        if (!forced && (st === EG_SUSTAIN || st === EG_RELEASE) && (e >= OPLL_EG_MUTE || h === 0)) return;
        const mask = (1 << this.egShift[o]) - 1;
        if (st === EG_ATTACK) {
            if (e > 0 && h > 0 && (cnt & mask & ~3) === 0) {
                const s = this.attackStep(o, cnt);
                if (s > 0) e = Math.max(0, e - (e >> s) - 1);
            }
        } else if (st === EG_DECAY) {
            if ((e >> 3) !== this.sl[o] && h > 0 && (cnt & mask) === 0) e = Math.min(OPLL_EG_MUTE, e + this.decayStep(o, cnt));
        } else if (h > 0 && (cnt & mask) === 0) {
            e = Math.min(OPLL_EG_MUTE, e + this.decayStep(o, cnt));
        }
        this.egOut[o] = e;
        if (st === EG_DAMP) {
            if (e >= OPLL_EG_MAX && (cnt & mask) === 0) {
                this.startEnvelope(o);
                if (o & 1) { this.pg[o] = 0; this.pg[o - 1] = 0; }      // the note restarts in phase
            }
        } else if (st === EG_ATTACK) {
            if (e === 0) { this.egState[o] = EG_DECAY; this.updateRate(o); }
        } else if (st === EG_DECAY) {
            if ((e >> 3) === this.sl[o]) { this.egState[o] = EG_SUSTAIN; this.updateRate(o); }
        }
        if (forced) this.egOut[o] = 0;
    }

    // log-sin value h (bit 15 = sign) of operator o -> linear output
    toLinear(h, o, am) {
        const e = this.egOut[o];
        if (e > OPLL_EG_MAX) return 0;
        const i = h + (Math.min(OPLL_EG_MUTE, e + this.tll[o] + am) << 4);
        const sh = (i & 0x7F00) >> 8;
        const res = sh > 11 ? 0 : (OPLL_EXP[(i & 0xFF) ^ 0xFF] + 1024) >> sh;
        return ((i & 0x8000) ? ~res : res) << 1;
    }

    sample() {
        const test = this.test;
        if (test & 2) { this.pmCnt = 0; this.amCnt = 0; }
        else {
            this.pmCnt = (this.pmCnt + ((test & 8) ? 1024 : 1)) & 8191;
            this.amCnt = (this.amCnt + ((test & 8) ? 64 : 1)) % 13440;
        }
        const lfoAm = OPLL_AM[this.amCnt >> 6], pmCol = this.pmCnt >> 10;
        this.egCounter = (this.egCounter + 1) & 0xFFFFF;
        const pg = this.pg, flags = this.flags;
        for (let o = 0; o < 12; o++) {
            this.envStep(o);
            const c = o >> 1, f = this.fnum[c];
            const pm = (flags[o] & 2) ? OPLL_PM[f >> 6][pmCol] : 0;
            const base = (test & 4) ? 0 : pg[o];
            pg[o] = (base + ((((f * 2 + pm) * OPLL_ML[this.ml[o]]) << this.blk[c]) >> 2)) & 0x7FFFF;
        }
        for (let c = 0; c < 6; c++) {
            const m = 2 * c, car = m + 1, fb = this.fb[c];
            const fm = fb ? (this.out1[m] + this.out0[m]) >> (9 - fb) : 0;
            this.out1[m] = this.out0[m];
            const mo = this.toLinear(OPLL_WAVES[(flags[m] >> 3) & 1][((pg[m] >> 9) + fm) & 1023], m, (flags[m] & 1) ? lfoAm : 0);
            this.out0[m] = mo;
            this.out1[car] = this.out0[car];
            const co = this.toLinear(OPLL_WAVES[(flags[car] >> 3) & 1][((pg[car] >> 9) + 2 * (mo >> 1)) & 1023], car,
                (flags[car] & 1) ? lfoAm : 0);
            this.out0[car] = co;
            this.chOut[c] = (-co) >> 1;
        }
    }

    // Average of the DAC level over the sample
    mean() {
        let sum = 0;
        for (let c = 0; c < 6; c++) sum += this.chOut[c];
        return sum * VRC7_UNIT;
    }

    // DAC level in the current slot
    output() {
        const c = VRC7_SLOTS[(36 - this.div) >> 1];
        this.level = c < 0 ? 0 : this.chOut[c] * 18 * VRC7_UNIT;
    }

    clock(n) {
        let d = this.div - n;
        while (d <= 0) { this.sample(); d += 36; }
        this.div = d;
        this.output();
    }

    save() {
        return { v: 2, regs: stateArray(this.regs), sel: this.sel, test: this.test,
            pg: stateArray(this.pg), egState: stateArray(this.egState), egOut: stateArray(this.egOut),
            key: stateArray(this.key), out0: stateArray(this.out0), out1: stateArray(this.out1),
            amCnt: this.amCnt, pmCnt: this.pmCnt, egCounter: this.egCounter, div: this.div, chOut: stateArray(this.chOut) };
    }

    load(s) {
        this.reset();
        if (!s) return;
        for (let i = 0; i < 0x40; i++) this.regs[i] = (s.regs && s.regs[i]) & 0xFF;
        this.sel = s.sel & 0xFF;
        if (s.v === 2) {
            this.test = s.test & 0x0F;
            for (let o = 0; o < 12; o++) {
                this.pg[o] = ((s.pg && s.pg[o]) | 0) & 0x7FFFF;
                const st = s.egState && s.egState[o];
                this.egState[o] = st >= EG_ATTACK && st <= EG_DAMP ? st : EG_RELEASE;
                const e = (s.egOut && s.egOut[o]) | 0;
                this.egOut[o] = e >= 0 && e <= OPLL_EG_MUTE ? e : OPLL_EG_MUTE;
                this.key[o] = (s.key && s.key[o]) ? 1 : 0;
                this.out0[o] = Math.max(-8192, Math.min(8191, (s.out0 && s.out0[o]) | 0));
                this.out1[o] = Math.max(-8192, Math.min(8191, (s.out1 && s.out1[o]) | 0));
            }
            this.amCnt = (s.amCnt >= 0 && s.amCnt < 13440) ? s.amCnt | 0 : 0;
            this.egCounter = (s.egCounter | 0) & 0xFFFFF;
            for (let c = 0; c < 6; c++) this.chOut[c] = Math.max(-4096, Math.min(4096, (s.chOut && s.chOut[c]) | 0));
        } else {
            // state of the earlier, approximate core: registers are kept, the notes end
            for (let c = 0; c < 6; c++) this.regs[0x20 + c] &= ~0x10;
        }
        this.pmCnt = (s.pmCnt | 0) & 8191;
        this.div = (s.div >= 1 && s.div <= 36) ? s.div | 0 : 36;
        this.output();
        for (let c = 0; c < 6; c++) this.refresh(c);
    }
}

// ----------------------------------------------------------------------------
// Mapper 85 - Konami VRC7 (NESdev wiki "VRC7", "VRC IRQ").  Registers (the
// second register of each pair is selected by A4 on VRC7a / submapper 2 and by
// A3 on VRC7b / submapper 1; submapper 0 accepts either line, i.e. A3 | A4):
//  $8000 / $8010|$8008  8 KB PRG at $8000 / $A000 (6 bits)
//  $9000               8 KB PRG at $C000 (6 bits);  $E000-$FFFF fixed last
//  $9010 / $9030       audio register select / data (A4 + A5, see VRC7 audio)
//  $A000-$D010         1 KB CHR banks 0-7 (8 bits): $A000, $A010, $B000, ...
//  $E000               bits 0-1 mirroring (0 V, 1 H, 2 single lower, 3 single
//                      upper), bit 6 sound silence/reset, bit 7 PRG-RAM enable
//  $E010 IRQ latch, $F000 IRQ control, $F010 IRQ acknowledge (VrcIrq)
// 8 KB PRG RAM at $6000-$7FFF (disabled at power-on until $E000 bit 7 is set).
// ----------------------------------------------------------------------------
class Mapper85 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 85;
        this.submapper = 0;
        this.prgReg = new Uint8Array(3);
        this.chrReg = new Uint8Array(8);
        this.ctrl = 0;
        this.irq = new VrcIrq(this);
        this.audio = new Vrc7Audio();
    }

    reset() {
        this.prgReg.fill(0); this.chrReg.fill(0);
        this.ctrl = 0;
        this.prgRamEnabled = false;
        this.irq.reset();
        this.irq.setLine(false);
        this.audio.reset();
    }

    updateBanks() {
        for (let i = 0; i < 3; i++) this.setPrg8(i, this.prgReg[i]);
        this.setPrg8(3, this.prgBanks8 - 1);
        for (let i = 0; i < 8; i++) this.setChr1(i, this.chrReg[i]);
    }

    writeCtrl(val) {
        this.ctrl = val;
        if (!this.fourScreen) this.mirroring = [1, 0, 2, 3][val & 3];
        this.prgRamEnabled = (val & 0x80) !== 0;
        if (val & 0x40) {                         // audio silence + reset (held while set)
            const pm = this.audio.pmCnt;
            this.audio.reset();
            this.audio.pmCnt = pm;                // the vibrato LFO is not reset (wiki)
        }
    }

    writeRegister(addr, val) {
        const sub = this.submapper;
        const line = sub === 1 ? 0x08 : sub === 2 ? 0x10 : 0x18;
        const hi = addr & 0xF000;
        if (hi === 0x9000 && (addr & 0x10)) { this.writeAudio(addr, val); return; }
        const idx = (addr & line) ? 1 : 0;
        switch (hi) {
            case 0x8000: this.prgReg[idx] = val & 0x3F; this.updateBanks(); break;
            case 0x9000: if (!idx) { this.prgReg[2] = val & 0x3F; this.updateBanks(); } break;
            case 0xA000: case 0xB000: case 0xC000: case 0xD000:
                this.chrReg[((hi - 0xA000) >> 11) | idx] = val; this.updateBanks(); break;
            case 0xE000: if (idx) this.irq.latch = val; else this.writeCtrl(val); break;
            case 0xF000: if (idx) this.irq.acknowledge(); else this.irq.writeControl(val); break;
        }
    }

    writeAudio(addr, val) {
        if (this.ctrl & 0x40) return;             // ignored while silenced
        if (addr & 0x20) this.audio.write(val); else this.audio.sel = val;
    }

    audioClock(n) { if (!(this.ctrl & 0x40)) this.audio.clock(n); }
    audioOutput() { return this.audio.level; }
    audioMean() { return (this.ctrl & 0x40) ? 0 : this.audio.mean(); }

    cpuClock(cycles) { this.irq.clock(cycles); this.audioClock(cycles); }

    saveRegs() {
        return { prgReg: stateArray(this.prgReg), chrReg: stateArray(this.chrReg), ctrl: this.ctrl, irq: this.irq.save(),
            audio: this.audio.save() };
    }

    loadRegs(r) {
        for (let i = 0; i < 3; i++) this.prgReg[i] = (r.prgReg && r.prgReg[i]) & 0x3F;
        for (let i = 0; i < 8; i++) this.chrReg[i] = (r.chrReg && r.chrReg[i]) & 0xFF;
        this.ctrl = r.ctrl & 0xFF;                // mirroring itself is restored by loadBase
        this.prgRamEnabled = (this.ctrl & 0x80) !== 0;
        this.irq.load(r.irq);
        this.audio.load(r.audio);
        if (this.ctrl & 0x40) this.audio.level = 0;
    }
}

// END block: Namco 163 / VRC7
// ============================================================================

Object.assign(MAPPER_CLASSES, {
    5: Mapper5,
    10: Mapper10,
    19: Mapper19,
    21: Mapper21,
    22: Mapper22,
    23: Mapper23,
    24: Mapper24,
    25: Mapper25,
    26: Mapper26,
    85: Mapper85,
    69: Mapper69
});

// ============================================================================
// Famicom Disk System (RAM adapter + disk drive), registry key 20 (fwNES).
// Behaviour per the NESdev wiki pages "Family Computer Disk System",
// "FDS disk format", "FDS file format" and "FDS audio".
//
// Memory: $6000-$DFFF 32 KB PRG RAM, $E000-$FFFF BIOS (8 KB, supplied by the
// user via nes.setFdsBios), 8 KB CHR RAM, mirroring from $4025 bit 3.
// Registers (ioRead / cpuWrite, reached through the NES bus for $4020-$5FFF):
//  $4020/$4021 timer reload lo/hi (not gated by $4023)
//  $4022 timer control: bit0 repeat, bit1 enable (writing with bit1 set copies
//        the reload value into the counter; bit1 clear stops it and acks)
//  $4023 bit0 disk I/O enable (0: $4025 := $06, all IRQ sources off and
//        acknowledged, $4026 := $7F), bit1 sound enable (0: audio reset),
//        bit7 DRAM refresh watchdog IRQ enable (0 acknowledges it)
//  $4024 write data (acks the byte-transfer flag / IRQ)
//  $4025 bit0 drive motor (1 = on), bit1 scan (0 = scan, 1 = transfer reset; the
//        wiki names these two the other way round, the BIOS sequence "stop $x6,
//        $x7, scan $x5" only fits this order), bit2 1 = read / 0 = write,
//        bit3 mirroring (1 = horizontal), bit4 CRC transfer, bit5 always 1,
//        bit6 CRC/transfer enable (0 resets CRC and the gap detector), bit7 IRQ
//        on byte transfer.  Writing it acknowledges the transfer IRQ.
//  $4026 external connector output
//  $4030 status: bit0 timer IRQ, bit1 refresh watchdog IRQ, bit3 = $4025.3,
//        bit4 CRC error, bit6 end of head, bit7 byte transfer flag.  Reading
//        acks the timer and watchdog IRQs, not the byte transfer.
//  $4031 read data (acks the byte-transfer flag / IRQ)
//  $4032 drive status: bit0 no disk, bit1 not ready, bit2 write protected/no disk
//  $4033 bit7 battery good (only while the motor runs), bits 0-6 = $4026 inputs
//  $4040-$408A, $4090/$4092 audio (FdsAudio below)
//
// Timer: every CPU cycle while enabled: if counter == 0 { IRQ, counter =
// reload, enable = repeat } else counter--.  So reload R fires R+1 cycles
// after the enabling write's cycle (R = 0: on the next cycle, and with repeat
// on every cycle).  A register access in CPU cycle k sees the state after the
// tick of cycle k (same contract as the APU, see nes.js).
//
// DRAM refresh watchdog: the adapter refreshes the PRG RAM in CPU cycles that do
// not access it.  A 7-bit counter counts the cycles outside $6000-$DFFF; its
// overflow reloads a 12-bit timer with 3245, every other cycle decrements it.
// When the timer underflows (code ran from PRG RAM without 128 free cycles in
// that time, e.g. a JMP-to-itself loop) the RAM contents are at risk: the IRQ
// asserts if $4023 bit 7 is set.  $4023 bit 0 = 0 holds the counters at 0 / 4095.
// The loss of RAM contents itself is not emulated.
//
// Disk: each side (65500 bytes in the .fds image, no gaps / CRCs) is turned
// into the byte stream the drive delivers: 28300 bits of gap (3537 zero
// bytes), then per block a start mark $80, the block, its CRC-16/KERMIT
// (over start mark + block, little endian) and a 976-bit gap (122 zero
// bytes); the rest of the side is zero.  One byte passes the head every
// 1792 master clocks = 149 1/3 CPU cycles.  Drive model (a Quick Disk drive: one
// spiral track, the head only runs from the start to the end and then returns):
//  - Motor on (bit0, disk in): FDS_SPINUP cycles to get up to speed, then the
//    head returns to the start of the side (FDS_RETURN_CYCLES per byte of the
//    distance; nothing to do after a full return) and waits there for scan.
//  - Scan (bit1 = 0) with the head at the start: a pass begins, the ready flag
//    ($4032 bit 1) goes to 0 and the stream passes byte by byte.
//  - Dropping scan during a pass clears ready and stops the transfers, but the
//    head keeps moving to the end of the side; setting scan again before that
//    continues in the middle of the side.
//  - End of the side: $4030 bit 6 set, not ready, the head returns by itself;
//    back at the start the flag clears and, with scan still set, the next pass
//    begins.  Until then transfers of $00 go on (the BIOS relies on them).
//  - Motor off: the head stays where it is.
// Spin-up and return speed are not documented; the return speed (a tenth of the
// byte time) and the logic follow ares, the spin-up time Mesen.  Read mode with $4025 bit6 = 1 waits for the
// first non-zero byte (the start mark, no transfer) and then sets the
// transfer flag for every byte; the CRC accumulator covers start mark, data
// and the two CRC bytes, $4030 bit 4 is set if it is non-zero after the
// second CRC byte.  Write mode sets the transfer flag every byte and writes
// $4024 (bit6 = 1) or $00 (bit6 = 0); with $4025 bit 4 set it writes the CRC
// of the block written since the last start mark instead.  Writes change the
// in-memory stream of the side (getDiskChanges / getDiskImage export them).
// NOT emulated: $4025 bit 5 = 0 effects, bit-level misalignment.
// ============================================================================
const FDS_SIDE_SIZE = 65500;
const FDS_LEAD_GAP = 3537;            // 28300 bits of gap before the first block
const FDS_BLOCK_GAP = 122;            // 976 bits between blocks
const FDS_STREAM_MIN = 81920;         // bytes per side in the stream (~6.8 s per pass, room for appended files)
const FDS_BYTE_THIRDS = 448;          // 149 1/3 CPU cycles per byte, in thirds of a cycle
const FDS_SPINUP = 50000;             // CPU cycles from motor start until the disk is up to speed
const FDS_RETURN_CYCLES = 16;         // CPU cycles per byte of head position on the way back to the start
const FDS_WD_START = 4095, FDS_WD_RELOAD = 3245;   // DRAM refresh watchdog timer: reset value / after 128 free cycles
const FDS_INSERT_DELAY = 1000000;     // CPU cycles a swapped disk stays out (~0.56 s), so games notice the change
const FDS_CRC_TABLE = new Uint16Array(256);
for (let n = 0; n < 256; n++) {       // CRC-16/KERMIT: reflected poly 0x1021 (0x8408), init 0
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (c >>> 1) ^ 0x8408 : c >>> 1;
    FDS_CRC_TABLE[n] = c;
}
function fdsCrc(crc, b) { return (crc >>> 8) ^ FDS_CRC_TABLE[(crc ^ b) & 0xFF]; }

// Base64 without btoa/atob (the core also runs in a bare vm context)
const FDS_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function fdsToB64(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 3) {
        const a = u8[i], b = i + 1 < u8.length ? u8[i + 1] : 0, c = i + 2 < u8.length ? u8[i + 2] : 0;
        const v = (a << 16) | (b << 8) | c;
        s += FDS_B64[v >> 18] + FDS_B64[(v >> 12) & 63] +
            (i + 1 < u8.length ? FDS_B64[(v >> 6) & 63] : '=') + (i + 2 < u8.length ? FDS_B64[v & 63] : '=');
    }
    return s;
}
function fdsFromB64(s) {
    if (typeof s !== 'string' || s.length % 4) return null;
    const n = s.length / 4 * 3 - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0);
    const out = new Uint8Array(n);
    let o = 0;
    for (let i = 0; i < s.length; i += 4) {
        let v = 0;
        for (let k = 0; k < 4; k++) {
            const ch = s[i + k];
            const d = ch === '=' ? 0 : FDS_B64.indexOf(ch);
            if (d < 0) return null;
            v = (v << 6) | d;
        }
        if (o < n) out[o++] = v >> 16;
        if (o < n) out[o++] = (v >> 8) & 255;
        if (o < n) out[o++] = v & 255;
    }
    return out;
}

// ----------------------------------------------------------------------------
// FDS audio (2C33 wavetable channel), per the NESdev wiki "FDS audio":
//  $4040-$407F 64 x 6-bit wave RAM (writable only while $4089 bit 7 is set,
//      which also holds the output; reads give the sample at the current wave
//      position unless write-enabled)
//  $4080 volume envelope: bit7 off (gain = bits 0-5), bit6 1 = up, bits 0-5 speed
//  $4082/$4083 12-bit wave pitch; $4083 bit7 halts the wave (accumulator reset,
//      the output is the sample at $4040, gain changes act at once) and makes the
//      envelopes run 4x faster, bit6 stops both envelopes
//  $4084 mod envelope (as $4080), $4085 7-bit signed mod counter
//  $4086/$4087 12-bit mod pitch; $4087 bit7 halts the mod unit (and allows
//      $4088 writes), bit6 forces a step on every tick
//  $4088 mod table write (3 bits) at the current position, position += 2
//  $4089 bit7 wave write enable / hold, bits 0-1 master volume 1, 2/3, 2/4, 2/5
//  $408A envelope speed multiplier (0 = envelopes off)
//  $4090 / $4092 read: $40 | volume gain / mod gain
// Envelopes tick every 8 * (speed + 1) * ($408A + 1) CPU cycles: +1 up to 32
// or -1 down to 0.  Mod and wave units tick every 16 CPU cycles: the 12-bit
// mod accumulator adds the mod pitch; its carry steps the 6-bit table
// position (each of the 32 entries applies twice) and changes the counter by
// 0, +1, +2, +4, reset, -4, -2, -1.  The wave pitch is
//   t = counter * gain; if (t & 15 && !(t & 0x800)) t += 0x20;
//   t = ((t + 0x400) >> 4) & 0xFF;  pitch' = (pitch * t) & 0xFFFFF
// (t = 64 without modulation, so pitch' = pitch * 64) and is added to a 24-bit
// accumulator whose bits 18-23 address the wave RAM, i.e. f = CPU * pitch / 2^22.
// The volume gain (clamped to 32) is latched when the wave position wraps to 0.
// Output: sample * gain/32 * master volume, scaled so the maximum is 2.4 x an
// APU pulse at volume 15, through a one-pole ~2 kHz low-pass.
// 4x envelopes: the wiki's register table states it without saying which of the
// two envelopes it means (both here); another paragraph there, Mesen and ares
// stop the envelopes instead.
// NOT emulated: the delayed first mod tick after $4087 bit 7, $4091/$4093-$4097
// reads.
// ----------------------------------------------------------------------------
const FDS_AUDIO_SCALE = 2.4 * 0.1488 / (63 * 32);   // mixer level per (sample * gain) unit at master volume 0
const FDS_MASTER_VOL = [1, 2 / 3, 2 / 4, 2 / 5];
const FDS_MOD_STEP = [0, 1, 2, 4, 0, -4, -2, -1];
const FDS_LOWPASS = 1 - Math.exp(-2 * Math.PI * 2000 * 16 / 1789773);   // one-pole ~2 kHz, applied every 16 cycles

class FdsAudio {
    constructor() {
        this.wave = new Uint8Array(64);
        this.modTable = new Uint8Array(32);
        this.reset();
    }

    reset() {
        this.wave.fill(0); this.modTable.fill(0);
        this.volCtl = 0x80; this.volGain = 0; this.volTimer = 0;
        this.modCtl = 0x80; this.modGain = 0; this.modTimer = 0;
        this.freq = 0; this.r4083 = 0; this.modFreq = 0; this.r4087 = 0x80;
        this.modCounter = 0; this.modPos = 0; this.modAcc = 0;
        this.waveAcc = 0; this.wavePos = 0; this.waveWrite = 0; this.master = 0; this.envSpeed = 0xFF;
        this.div = 0; this.sample = 0; this.curVol = 0; this.level = 0;
    }

    // $4023 bit 1 cleared: generator reset (volume 0, wave accumulator and mod counter cleared)
    halt() {
        this.waveAcc = 0; this.wavePos = 0; this.modCounter = 0;
        this.curVol = 0; this.sample = 0; this.level = 0;
    }

    envPeriod(ctl) { return 8 * ((ctl & 63) + 1) * (this.envSpeed + 1); }

    write(addr, v) {
        if (addr < 0x4080) { if (this.waveWrite) this.wave[addr & 63] = v & 63; return; }
        switch (addr) {
            case 0x4080:
                this.volCtl = v; if (v & 0x80) this.volGain = v & 63;
                this.volTimer = this.envPeriod(v); break;
            case 0x4082: this.freq = (this.freq & 0xF00) | v; break;
            case 0x4083:
                this.freq = (this.freq & 0xFF) | ((v & 15) << 8);
                this.r4083 = v & 0xC0;
                if (v & 0x80) { this.waveAcc = 0; this.wavePos = 0; }
                if (v & 0x40) { this.volTimer = this.envPeriod(this.volCtl); this.modTimer = this.envPeriod(this.modCtl); }
                break;
            case 0x4084:
                this.modCtl = v; if (v & 0x80) this.modGain = v & 63;
                this.modTimer = this.envPeriod(v); break;
            case 0x4085: this.modCounter = ((v & 0x7F) ^ 0x40) - 0x40; break;
            case 0x4086: this.modFreq = (this.modFreq & 0xF00) | v; break;
            case 0x4087:
                this.modFreq = (this.modFreq & 0xFF) | ((v & 15) << 8);
                this.r4087 = v & 0xC0;
                if (v & 0x80) this.modAcc = 0;
                break;
            case 0x4088:
                if (this.r4087 & 0x80) { this.modTable[this.modPos >> 1] = v & 7; this.modPos = (this.modPos + 2) & 63; }
                break;
            case 0x4089: this.waveWrite = v & 0x80; this.master = v & 3; break;
            case 0x408A: this.envSpeed = v; break;
        }
    }

    read(addr, bus) {
        if (addr < 0x4080) return (bus & 0xC0) | this.wave[this.waveWrite ? addr & 63 : this.wavePos];
        if (addr === 0x4090) return 0x40 | this.volGain;
        if (addr === 0x4092) return 0x40 | this.modGain;
        return bus;
    }

    // Wave pitch after frequency modulation (see the header comment)
    modPitch() {
        let t = this.modCounter * this.modGain;
        if ((t & 0x0F) && !(t & 0x800)) t += 0x20;
        t = ((t + 0x400) >> 4) & 0xFF;
        return (this.freq * t) & 0xFFFFF;
    }

    clock(n) {
        // envelopes ($4083 bit 7: 4x speed)
        if (!(this.r4083 & 0x40) && this.envSpeed !== 0) {
            const en = (this.r4083 & 0x80) ? n * 4 : n;
            if (!(this.volCtl & 0x80)) {
                let t = this.volTimer - en;
                while (t <= 0) {
                    t += this.envPeriod(this.volCtl);
                    if (this.volCtl & 0x40) { if (this.volGain < 32) this.volGain++; } else if (this.volGain > 0) this.volGain--;
                }
                this.volTimer = t;
            }
            if (!(this.modCtl & 0x80)) {
                let t = this.modTimer - en;
                while (t <= 0) {
                    t += this.envPeriod(this.modCtl);
                    if (this.modCtl & 0x40) { if (this.modGain < 32) this.modGain++; } else if (this.modGain > 0) this.modGain--;
                }
                this.modTimer = t;
            }
        }
        // mod + wave units every 16 cycles
        const d = this.div + n;
        let ticks = d >> 4;
        this.div = d & 15;
        while (ticks-- > 0) this.tick();
    }

    tick() {
        if (!(this.r4087 & 0x80)) {
            let carry = (this.r4087 & 0x40) !== 0;
            if (!carry && this.modFreq !== 0) {
                const a = this.modAcc + this.modFreq;
                carry = a > 0xFFF;
                this.modAcc = a & 0xFFF;
            }
            if (carry) {
                const v = this.modTable[this.modPos >> 1];
                this.modCounter = v === 4 ? 0 : ((this.modCounter + FDS_MOD_STEP[v] + 64) & 127) - 64;
                this.modPos = (this.modPos + 1) & 63;
            }
        }
        if (!(this.r4083 & 0x80)) {
            const a = this.waveAcc + this.modPitch();
            if (a > 0xFFFFFF) this.curVol = this.volGain < 32 ? this.volGain : 32;   // wrapped to position 0
            this.waveAcc = a & 0xFFFFFF;
            this.wavePos = this.waveAcc >>> 18;
        } else this.curVol = this.volGain < 32 ? this.volGain : 32;        // halted at position 0: the gain is taken over
        if (!this.waveWrite) this.sample = this.wave[this.wavePos];
        const target = this.sample * this.curVol * FDS_MASTER_VOL[this.master] * FDS_AUDIO_SCALE;
        const lv = this.level, diff = target - lv;
        if (diff !== 0) this.level = (diff > 1e-7 || diff < -1e-7) ? lv + diff * FDS_LOWPASS : target;
    }

    save() {
        const s = {};
        for (const k of FdsAudio.KEYS) s[k] = this[k];
        s.wave = fdsToB64(this.wave); s.modTable = stateArray(this.modTable);
        return s;
    }

    load(s) {
        this.reset();
        if (!s) return;
        for (const k of FdsAudio.KEYS) if (typeof s[k] === 'number') this[k] = s[k];
        const w = fdsFromB64(s.wave);
        if (w && w.length === 64) this.wave.set(w);
        if (isStateArray(s.modTable)) for (let i = 0; i < 32; i++) this.modTable[i] = s.modTable[i] & 7;
    }
}
FdsAudio.KEYS = ['volCtl', 'volGain', 'volTimer', 'modCtl', 'modGain', 'modTimer', 'freq', 'r4083', 'modFreq', 'r4087',
    'modCounter', 'modPos', 'modAcc', 'waveAcc', 'wavePos', 'waveWrite', 'master', 'envSpeed', 'div', 'sample', 'curVol', 'level'];

class MapperFDS extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 20;
        this.audio = new FdsAudio();
        this.prgRam = new Uint8Array(32768);  // $6000-$DFFF
        this.bios = null;
        this.images = [];          // per side: the 65500 bytes as loaded
        this.orig = [];            // per side: stream built from the loaded image
        this.streams = [];         // per side: current stream (written to by the game)
        this.writeProtect = false;
        this.diskWrites = 0;       // bytes written to any disk side so far (front end: "dirty" check)
        this.diskVersion = 0;      // bumped whenever a stream byte changes (getDiskChanges cache)
        this.diffCache = null;
        this.ramAt = new Float64Array(1024).fill(-1);      // watchdog: [cycle & 1023] = cycle of a PRG RAM access
        this.reset();
    }

    // ---- image handling (static, also used by nes.js and the tests) ----
    // Returns an array of sides (Uint8Array(65500) each) or null if `u8` is not an FDS image.
    static parseImage(u8) {
        if (!u8 || u8.length < 16) return null;
        let off, count;
        if (u8[0] === 0x46 && u8[1] === 0x44 && u8[2] === 0x53 && u8[3] === 0x1A) {
            off = 16;
            count = u8[4];
        } else if (u8[0] === 0x01 && String.fromCharCode.apply(null, u8.subarray(1, 15)) === '*NINTENDO-HVC*') {
            off = 0;
            count = 0;
        } else return null;
        const avail = Math.ceil((u8.length - off) / FDS_SIDE_SIZE);
        if (!count || count > avail) count = avail;
        const sides = [];
        for (let i = 0; i < count; i++) {
            const s = new Uint8Array(FDS_SIDE_SIZE);
            s.set(u8.subarray(off + i * FDS_SIDE_SIZE, Math.min(u8.length, off + (i + 1) * FDS_SIDE_SIZE)));
            sides.push(s);
        }
        if (!sides.length) throw new Error('FDS image contains no disk side');
        return sides;
    }

    // Blocks of one side in image order: [{type, off, len}] (stops at the first invalid block type)
    static scanBlocks(side) {
        const blocks = [];
        let i = 0, fileSize = 0;
        while (i < side.length) {
            const t = side[i];
            let len;
            if (t === 1) len = 56;
            else if (t === 2) len = 2;
            else if (t === 3) { len = 16; if (i + 14 < side.length) fileSize = side[i + 13] | (side[i + 14] << 8); }
            else if (t === 4) len = 1 + fileSize;
            else break;
            len = Math.min(len, side.length - i);
            blocks.push({ type: t, off: i, len });
            i += len;
        }
        return blocks;
    }

    // .fds side -> drive byte stream (gaps, start marks, CRCs)
    static buildStream(side) {
        const blocks = MapperFDS.scanBlocks(side);
        let need = FDS_LEAD_GAP;
        for (const b of blocks) need += 1 + b.len + 2 + FDS_BLOCK_GAP;
        const out = new Uint8Array(Math.max(FDS_STREAM_MIN, need + 4096));
        let o = FDS_LEAD_GAP;
        for (const b of blocks) {
            out[o++] = 0x80;
            let crc = fdsCrc(0, 0x80);
            for (let k = 0; k < b.len; k++) { const v = side[b.off + k]; out[o++] = v; crc = fdsCrc(crc, v); }
            out[o++] = crc & 0xFF;
            out[o++] = crc >> 8;
            o += FDS_BLOCK_GAP;
        }
        return out;
    }

    // Drive byte stream -> .fds side (65500 bytes): skip gaps, take the block after each
    // start mark (length from its type), drop the CRC.  Stops at an invalid block type.
    static decodeStream(stream) {
        const side = new Uint8Array(FDS_SIDE_SIZE);
        let p = 0, o = 0, fileSize = 0;
        while (p < stream.length && o < FDS_SIDE_SIZE) {
            while (p < stream.length && stream[p] === 0) p++;
            p++;                                       // start mark
            if (p >= stream.length) break;
            const t = stream[p];
            let len;
            if (t === 1) len = 56;
            else if (t === 2) len = 2;
            else if (t === 3) { len = 16; fileSize = stream[p + 13] | (stream[p + 14] << 8); }
            else if (t === 4) len = 1 + fileSize;
            else break;
            if (p + len > stream.length) break;
            const n = Math.min(len, FDS_SIDE_SIZE - o);
            side.set(stream.subarray(p, p + n), o);
            o += n;
            p += len + 2;                              // block + CRC
        }
        return side;
    }

    // Called by NES.loadFDS instead of load()
    loadDisk(bios, sides) {
        this.bios = bios;
        this.prgRom = bios;                            // non-null: CPU reset reads the vector, loadState accepts
        this.chrRom = null; this.chrData = this.chrRam; this.chrWritable = true;
        this.chrBanks1 = 8; this.chrBanks8 = 1;
        this.images = sides.map(s => s.slice());
        this.orig = sides.map(s => MapperFDS.buildStream(s));
        this.streams = this.orig.map(s => s.slice());
        this.diskWrites = 0;
        this.diskVersion++;
        this.reset();
        this.updateBanks();
        this.side = 0;                                 // disk 1 side A inserted at power-on
    }

    reset() {
        this.clock = 0;            // CPU cycle up to which timer / drive / audio have run
        this.timerReload = 0; this.timerCounter = 0; this.timerCtl = 0; this.timerOn = false;
        this.timerIrq = false; this.diskIrq = false; this.wdIrq = false;
        this.wdRefresh = 0; this.wdTimer = FDS_WD_START;   // refresh counter / watchdog timer
        this.wdRefreshPrev = 0; this.wdTimerPrev = FDS_WD_START;   // before the last tick, see ramAccess
        if (this.ramAt) this.ramAt.fill(-1);
        this.r4023 = 0; this.ctrl = 0x06; this.ext = 0x7F; this.writeData = 0; this.readData = 0;
        this.transfer = false; this.badCrc = false; this.crc = 0; this.crcCount = 0;
        this.gapEnded = false; this.wBlock = -1; this.wInBlock = false;
        this.side = -1; this.pendingSide = -1; this.insertDelay = 0;
        this.pos = 0; this.running = false; this.scanning = false; this.atEnd = false;
        this.spinup = FDS_SPINUP; this.headReturn = 0; this.byteTimer = FDS_BYTE_THIRDS; this.crcOut = 0;
        this.mirroring = 1;
        if (this.audio) this.audio.reset();
        if (this.nes && this.nes.cpu) this.nes.cpu.setIRQ(IRQ_MAPPER, false);
    }

    updateBanks() { this.setChr8(0); }

    // ---- disk handling API (wrapped by nes.js) ----
    sideCount() { return this.streams.length; }
    currentSide() { return this.side; }
    eject() { this.side = -1; this.pendingSide = -1; this.insertDelay = 0; this.headStop(); }
    // Insert side n; if a disk is in, it is ejected first and n goes in after FDS_INSERT_DELAY cycles.
    insert(n) {
        if (!(n >= 0 && n < this.streams.length)) return false;
        if (this.side >= 0 && this.side !== n) {
            this.eject();
            this.pendingSide = n;
            this.insertDelay = FDS_INSERT_DELAY;
        } else if (this.side < 0) {
            this.pendingSide = -1; this.insertDelay = 0;
            this.side = n;
        }
        return true;
    }

    // ---- CPU bus ----
    cpuRead(addr) {
        if (addr >= 0xE000) return this.bios[addr - 0xE000];
        if (addr >= 0x6000) { this.ramAccess(); return this.prgRam[addr - 0x6000]; }
        return this.ioRead(addr);
    }

    // Read without side effects (debugger)
    peek(addr) { return addr >= 0xE000 ? this.bios[addr - 0xE000] : this.prgRam[addr - 0x6000]; }

    cpuWrite(addr, val) {
        if (addr >= 0x6000) { if (addr < 0xE000) { this.ramAccess(); this.prgRam[addr - 0x6000] = val; } return; }
        this.sync();
        switch (addr) {
            case 0x4020: this.timerReload = (this.timerReload & 0xFF00) | val; return;
            case 0x4021: this.timerReload = (this.timerReload & 0x00FF) | (val << 8); return;
            case 0x4022:
                if (!(this.r4023 & 1)) return;
                this.timerCtl = val & 3;
                if (val & 2) { this.timerOn = true; this.timerCounter = this.timerReload; }
                else { this.timerOn = false; this.timerIrq = false; this.updateIrq(); }
                return;
            case 0x4023:
                this.r4023 = val;
                if (!(val & 1)) {
                    this.timerOn = false; this.timerIrq = false; this.diskIrq = false; this.transfer = false;
                    this.wdRefresh = 0; this.wdTimer = FDS_WD_START;
                    this.ctrl = 0x06; this.ext = 0x7F;
                    this.applyCtrl();
                }
                if ((val & 0x81) !== 0x81) this.wdIrq = false;
                this.updateIrq();
                if (!(val & 2)) this.audio.halt();
                return;
            case 0x4024:
                if (!(this.r4023 & 1)) return;
                this.writeData = val; this.transfer = false; this.diskIrq = false; this.updateIrq();
                return;
            case 0x4025:
                if (!(this.r4023 & 1)) return;
                this.ctrl = val;
                this.diskIrq = false; this.updateIrq();
                this.applyCtrl();
                return;
            case 0x4026:
                if (this.r4023 & 1) this.ext = val;
                return;
        }
        if (addr >= 0x4040 && addr < 0x408B && (this.r4023 & 2)) this.audio.write(addr, val);
    }

    // $4018-$5FFF reads (nes.js calls this for mappers that define it)
    ioRead(addr) {
        const bus = this.nes.cpu.bus;
        if (addr >= 0x4030 && addr <= 0x4033) {
            this.sync();
            if (addr === 0x4030) {
                const v = (this.timerIrq ? 1 : 0) | (this.wdIrq ? 2 : 0) | (this.ctrl & 0x08) | (this.badCrc ? 0x10 : 0) |
                    (this.atEnd ? 0x40 : 0) | (this.transfer ? 0x80 : 0) | (bus & 0x24);
                if (this.timerIrq || this.wdIrq) { this.timerIrq = false; this.wdIrq = false; this.updateIrq(); }
                return v;
            }
            if (addr === 0x4031) {
                this.transfer = false; this.diskIrq = false; this.updateIrq();
                return this.readData;
            }
            if (addr === 0x4032) {
                const none = this.side < 0;
                return (bus & 0xF8) | (none ? 1 : 0) | ((none || !this.scanning || this.atEnd || (this.ctrl & 2)) ? 2 : 0) |
                    ((none || this.writeProtect) ? 4 : 0);
            }
            return (this.ext & 0x7F) | ((this.ctrl & 1) ? 0x80 : 0);   // $4033
        }
        if (addr >= 0x4040 && addr < 0x40A0) {
            this.sync();
            return this.audio.read(addr, bus);
        }
        return bus;
    }

    // ---- expansion audio (APU.step reads audioOutput every cycle) ----
    audioOutput() { return this.audio.level; }
    audioClock(n) { this.audio.clock(n); }

    // ---- clocking ----
    // Run everything up to and including the tick of the current access cycle.
    sync() { this.advance(this.nes.cpu.cycles + 1); }

    // Once per CPU cycle (NES.syncAPU, which has already counted the cycle in apuCycle):
    // timer, drive and audio run up to and including that cycle, so an IRQ is on the line
    // at the interrupt poll of exactly the cycle it was asserted in.
    cpuClock() { const t = this.nes.apuCycle; if (t > this.clock) this.advance(t); }

    // Ticks of the CPU cycles clock .. to-1
    advance(to) {
        const start = this.clock;
        const n = to - start;
        if (n <= 0) { if (n < 0) this.clock = to; return; }
        this.clock = to;
        if (this.timerOn) this.clockTimer(start, n);
        if (this.r4023 & 1) for (let k = start; k < to; k++) this.clockWatchdog(this.ramAt[k & 1023] === k);
        if (this.insertDelay > 0 && (this.insertDelay -= n) <= 0) {
            this.insertDelay = 0; this.side = this.pendingSide; this.pendingSide = -1;
            this.applyCtrl();
        }
        if (this.running) this.clockDisk(start, n);
        if (this.r4023 & 2) this.audioClock(n);
    }

    // ---- DRAM refresh watchdog (see the header comment) ----
    // PRG RAM access in the current CPU cycle. The cycle's tick normally follows later; a write at $8000-$DFFF
    // comes after it (NES.cpuWrite has caught up already), then the tick is taken back and repeated.
    ramAccess() {
        const c = this.nes.cpu.cycles;
        this.ramAt[c & 1023] = c;
        if (this.clock === c + 1 && (this.r4023 & 1)) {
            this.wdRefresh = this.wdRefreshPrev; this.wdTimer = this.wdTimerPrev;
            this.clockWatchdog(true);
        }
    }

    clockWatchdog(ram) {
        this.wdRefreshPrev = this.wdRefresh; this.wdTimerPrev = this.wdTimer;
        if (!ram && (this.wdRefresh = (this.wdRefresh + 1) & 127) === 0) { this.wdTimer = FDS_WD_RELOAD; return; }
        if (--this.wdTimer < 0) {
            this.wdTimer = FDS_WD_START;
            if (this.r4023 & 0x80) { this.wdIrq = true; this.updateIrq(); }
        }
    }

    clockTimer(start, n) {
        while (n > 0 && this.timerOn) {
            const c = this.timerCounter;
            if (n <= c) { this.timerCounter = c - n; return; }
            n -= c + 1;
            const at = start + c;
            start = at + 1;
            this.timerCounter = this.timerReload;
            if (!(this.timerCtl & 1)) this.timerOn = false;
            this.timerIrq = true;
            this.raiseIrq(at);
        }
    }

    raiseIrq() { this.updateIrq(); }

    updateIrq() {
        const cpu = this.nes && this.nes.cpu;
        if (cpu) cpu.setIRQ(IRQ_MAPPER, this.timerIrq || this.diskIrq || this.wdIrq);
    }

    // ---- drive ----
    applyCtrl() {
        this.mirroring = (this.ctrl & 0x08) ? 0 : 1;
        const run = this.side >= 0 && (this.ctrl & 1) !== 0;
        if (!run) this.headStop();
        else if (!this.running) { this.running = true; this.spinup = FDS_SPINUP; this.headReturn = this.pos * FDS_RETURN_CYCLES; }
        if (!(this.ctrl & 0x40)) { this.gapEnded = false; this.crc = 0; this.crcCount = 0; this.badCrc = false; this.wInBlock = false; }
        if (!(this.ctrl & 0x10)) this.crcCount = 0;
    }

    // Motor off / disk out: the head stays where it is (also on its way back)
    headStop() {
        if (this.headReturn > 0) { this.pos = Math.ceil(this.headReturn / FDS_RETURN_CYCLES); this.headReturn = 0; }
        this.running = false; this.scanning = false;
        this.spinup = FDS_SPINUP;
    }

    clockDisk(start, n) {
        if (this.scanning && !this.atEnd && this.byteTimer > 3 * n) { this.byteTimer -= 3 * n; return; }    // nothing happens
        if (this.spinup > 0) {
            if (n < this.spinup) { this.spinup -= n; return; }
            start += this.spinup; n -= this.spinup;
            this.spinup = 0;
        }
        do {
            const back = !this.scanning || this.atEnd;         // head on its way back or at the start
            if (back && this.headReturn <= 0) {                // at the start
                this.pos = 0; this.atEnd = false;
                if (this.ctrl & 2) { this.scanning = false; return; }
                if (!this.scanning) { this.scanning = true; this.byteTimer = FDS_BYTE_THIRDS; }
                continue;
            }
            let k = n;                                         // cycles until the next event
            if (back && this.headReturn < k) k = this.headReturn;
            if (this.scanning) {
                const c = ((this.byteTimer + 2) / 3) | 0;
                if (c < k) k = c;
                this.byteTimer -= 3 * k;
            }
            if (back) this.headReturn -= k;
            start += k; n -= k;
            // the byte completes in the cycle where the countdown reached 0
            if (this.scanning && this.byteTimer <= 0) { this.byteTimer += FDS_BYTE_THIRDS; this.diskByte(start - 1); }
        } while (n > 0);
    }

    diskByte(at) {
        const s = this.streams[this.side];
        const ctrl = this.ctrl;
        const inside = this.pos < s.length;
        if (ctrl & 0x02) {                             // scan dropped: the head passes, no transfer
        } else if (ctrl & 0x04) {                      // read
            const b = inside ? s[this.pos] : 0;
            if (!(ctrl & 0x40)) { this.gapEnded = false; this.crc = 0; }
            else if (!this.gapEnded) {
                if (b !== 0) { this.gapEnded = true; this.crc = fdsCrc(0, b); this.crcCount = 0; this.badCrc = false; }
            } else {
                this.crc = fdsCrc(this.crc, b);
                this.readData = b;
                this.byteTransferred(at);
                if (ctrl & 0x10) { if (++this.crcCount === 2) this.badCrc = this.crc !== 0; }
            }
        } else {                                       // write
            let out;
            if (!(ctrl & 0x10)) {
                out = (ctrl & 0x40) ? this.writeData : 0;
                if (out !== 0 && !this.wInBlock) { this.wInBlock = true; this.wBlock = this.pos; }
                this.byteTransferred(at);
            } else {
                if (this.crcCount === 0) {
                    let c = 0;
                    if (this.wInBlock) for (let p = this.wBlock; p < this.pos && p < s.length; p++) c = fdsCrc(c, s[p]);
                    this.crcOut = c;
                    this.wInBlock = false;
                }
                out = this.crcCount < 2 ? (this.crcOut >> (8 * this.crcCount)) & 0xFF : 0;
                this.crcCount++;
            }
            if (inside && !this.writeProtect) {
                if (s[this.pos] !== out) { s[this.pos] = out; this.diskVersion++; }
                this.diskWrites++;
            }
        }
        if (inside) {
            this.pos++;
            if (this.pos >= s.length) { this.atEnd = true; this.headReturn = this.pos * FDS_RETURN_CYCLES; }
        }
    }

    byteTransferred(at) {
        this.transfer = true;
        if (this.ctrl & 0x80) { this.diskIrq = true; this.raiseIrq(at); }
    }

    // ---- disk contents (persisting writes) ----
    // Current disk as an .fds file with fwNES header (gaps / CRCs stripped again)
    getDiskImage() {
        const out = new Uint8Array(16 + this.streams.length * FDS_SIDE_SIZE);
        out.set([0x46, 0x44, 0x53, 0x1A, this.streams.length]);
        this.streams.forEach((s, i) => out.set(MapperFDS.decodeStream(s), 16 + i * FDS_SIDE_SIZE));
        return out;
    }

    // Changed byte runs of the streams against the loaded image (null: nothing changed).
    // {v: 1, sides: [{side, len, runs: [[offset, base64], ...]}]}; runs closer than 16 bytes are merged.
    // Same, cached: the diff only changes when the game changes a stream byte (diskVersion). Used by the
    // rewind snapshots (every few frames), which must not scan both disk sides each time.
    getDiskChangesCached() {
        const c = this.diffCache;
        if (c && c.version === this.diskVersion && c.streams === this.streams) return c.diff;
        const diff = this.getDiskChanges();
        this.diffCache = { version: this.diskVersion, streams: this.streams, diff };
        return diff;
    }

    getDiskChanges() {
        const sides = [];
        this.streams.forEach((s, i) => {
            const o = this.orig[i], runs = [];
            let p = 0;
            while (p < s.length) {
                if (s[p] === o[p]) { p++; continue; }
                let e = p + 1, last = p;
                while (e < s.length && e - last <= 16) { if (s[e] !== o[e]) last = e; e++; }
                runs.push([p, fdsToB64(s.subarray(p, last + 1))]);
                p = last + 1;
            }
            if (runs.length) sides.push({ side: i, len: s.length, runs });
        });
        return sides.length ? { v: 1, sides } : null;
    }

    // Restores the streams = loaded image + `diff` (from getDiskChanges); false (and no change) if invalid.
    setDiskChanges(diff) {
        const next = this.orig.map(o => o.slice());
        if (diff) {
            if (diff.v !== 1 || !Array.isArray(diff.sides)) return false;
            for (const d of diff.sides) {
                const s = next[d && d.side];
                if (!s || d.len !== s.length || !Array.isArray(d.runs)) return false;
                for (const r of d.runs) {
                    const bytes = Array.isArray(r) ? fdsFromB64(r[1]) : null;
                    if (!bytes || !(r[0] >= 0) || r[0] + bytes.length > s.length) return false;
                    s.set(bytes, r[0]);
                }
            }
        }
        this.streams = next;
        this.diskVersion++;
        return true;
    }

    // Replaces the disk contents with the sides of an .fds image of the same game (front end: import of an
    // exported disk). Every side must exist in the loaded image and fit into its stream; false (and no change)
    // otherwise. The streams keep the length of the loaded image, so getDiskChanges() stays compatible.
    setDiskImage(sides) {
        if (!Array.isArray(sides) || sides.length !== this.orig.length) return false;
        const next = [];
        for (let i = 0; i < sides.length; i++) {
            const built = MapperFDS.buildStream(sides[i]);
            const len = this.orig[i].length;
            for (let p = len; p < built.length; p++) if (built[p] !== 0) return false;   // does not fit
            const s = new Uint8Array(len);
            s.set(built.subarray(0, len));
            next.push(s);
        }
        this.streams = next;
        this.diskVersion++;
        return true;
    }

    // ---- savestate: RAM as base64, disk as a diff (a few hundred bytes unless the game wrote a lot) ----
    saveRegs() {
        const r = {};
        for (const k of MapperFDS.STATE_KEYS) r[k] = this[k];
        r.audio = this.audio.save();
        // PRG RAM accesses of cycles that are not ticked yet
        r.ramAt = [];
        for (let k = this.clock, e = this.nes.cpu.cycles; k < e && k < this.clock + 1024; k++) if (this.ramAt[k & 1023] === k) r.ramAt.push(k);
        return r;
    }

    saveState() {
        const raw = STATE_SNAPSHOT.raw;
        return { mapper: this.id, ram: raw ? this.prgRam.slice() : fdsToB64(this.prgRam),
            chr: raw ? this.chrRam.slice() : fdsToB64(this.chrRam), mirroring: this.mirroring,
            sides: this.streams.length, regs: this.saveRegs(), disk: raw ? this.getDiskChangesCached() : this.getDiskChanges() };
    }

    loadState(s) {
        if (!s || s.mapper !== this.id || s.sides !== this.streams.length) return false;
        const ram = ArrayBuffer.isView(s.ram) ? s.ram : fdsFromB64(s.ram);
        const chr = ArrayBuffer.isView(s.chr) ? s.chr : fdsFromB64(s.chr);
        if (!ram || ram.length !== this.prgRam.length || !chr || chr.length !== this.chrRam.length) return false;
        if (!this.setDiskChanges(s.disk || null)) return false;
        this.prgRam.set(ram);
        this.chrRam.set(chr);
        const r = s.regs || {};
        this.headReturn = 0; this.wdRefresh = 0; this.wdTimer = FDS_WD_START; this.wdIrq = false;     // states from before these
        for (const k of MapperFDS.STATE_KEYS) {
            const v = r[k];
            if (typeof v === typeof this[k]) this[k] = v;
        }
        if (this.side >= this.streams.length) this.side = -1;
        if (this.pendingSide >= this.streams.length) this.pendingSide = -1;
        this.running = this.side >= 0 && (this.ctrl & 1) !== 0;
        this.ramAt.fill(-1);
        if (Array.isArray(r.ramAt)) for (const k of r.ramAt) if (k >= 0) this.ramAt[k & 1023] = k;
        this.mirroring = (this.ctrl & 0x08) ? 0 : 1;
        this.audio.load(r.audio);
        this.updateIrq();
        return true;
    }
}
MapperFDS.STATE_KEYS = ['clock', 'timerReload', 'timerCounter', 'timerCtl', 'timerOn', 'timerIrq', 'diskIrq',
    'r4023', 'ctrl', 'ext', 'writeData', 'readData', 'transfer', 'badCrc', 'crc', 'crcCount', 'crcOut',
    'gapEnded', 'wBlock', 'wInBlock', 'side', 'pendingSide', 'insertDelay', 'pos', 'running', 'scanning',
    'atEnd', 'spinup', 'headReturn', 'byteTimer', 'diskWrites', 'wdRefresh', 'wdTimer', 'wdIrq', 'wdRefreshPrev', 'wdTimerPrev'];
MAPPER_CLASSES[20] = MapperFDS;
