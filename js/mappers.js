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

        this.prgRamEnabled = true;   // false: no RAM chip, or disabled by a register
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

    // ---- hooks for subclasses ----
    reset() {}                         // power-on register values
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
            prgRam: Array.from(this.prgRam),
            chrRam: this.chrWritable ? Array.from(this.chrRam) : null,
            mirroring: this.mirroring
        };
    }

    // Returns false (and changes nothing) if the state is not ours.
    loadBase(s) {
        if (!s || s.mapper !== this.id || !Array.isArray(s.prgRam) || s.prgRam.length !== this.prgRam.length) return false;
        if (s.chrRam !== null && s.chrRam !== undefined &&
            (!Array.isArray(s.chrRam) || s.chrRam.length !== this.chrRam.length)) return false;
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
class Mapper4 extends Mapper {
    constructor(nes) {
        super(nes);
        this.id = 4;
        this.bankSelect = 0;
        this.bankData = new Uint8Array(8);
        this.prgMode = 0;
        this.chrMode = 0;
        this.irqCounter = 0;
        this.irqLatch = 0;
        this.irqEnabled = false;
        this.irqReload = false;
    }

    reset() {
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
                } else {
                    this.bankData[this.bankSelect] = val;
                }
                this.updateBanks();
                break;
            case 1:
                if (even) {
                    if (!this.fourScreen) this.mirroring = (val & 1) ? 0 : 1;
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
        if (this.irqCounter === 0 || this.irqReload) {
            this.irqCounter = this.irqLatch;
        } else {
            this.irqCounter--;
        }
        this.irqReload = false;
        if (this.irqCounter === 0 && this.irqEnabled) {
            this.nes.cpu.setIRQ(IRQ_MAPPER, true);
        }
    }

    saveRegs() {
        return {
            bankSelect: this.bankSelect, bankData: Array.from(this.bankData),
            prgMode: this.prgMode, chrMode: this.chrMode,
            irqCounter: this.irqCounter, irqLatch: this.irqLatch,
            irqEnabled: this.irqEnabled, irqReload: this.irqReload,
            prgRamEnabled: this.prgRamEnabled, prgRamWritable: this.prgRamWritable
        };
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
    constructor(nes) { super(nes); this.id = 87; this.chrBank = 0; this.prgRamEnabled = false; }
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
// exchanges $8000 and $C000.  Mapper 23/25 are treated as VRC4 (superset).
// Simplifications: VRC2 boards' 1-bit $6000 latch is replaced by plain 8 KB
// RAM; VRC4 WRAM enable defaults to enabled at power-on.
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
    }

    reset() {
        this.prgReg = [0, 0];
        this.chrReg.fill(0);
        this.swapMode = 0;
        this.prgRamEnabled = true;
        this.irq.reset();
        this.irq.setLine(false);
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
        return { prgReg: this.prgReg.slice(), chrReg: Array.from(this.chrReg), swapMode: this.swapMode,
            prgRamEnabled: this.prgRamEnabled, irq: this.irq.save() };
    }

    loadRegs(r) {
        this.prgReg = [(r.prgReg && r.prgReg[0]) & 0x1F, (r.prgReg && r.prgReg[1]) & 0x1F];
        for (let i = 0; i < 8; i++) this.chrReg[i] = ((r.chrReg && r.chrReg[i]) | 0) & 0x1FF;
        this.swapMode = r.swapMode ? 1 : 0;
        this.prgRamEnabled = r.prgRamEnabled !== false;
        this.irq.load(r.irq);
    }
}

// VRC4 flavours own the IRQ clock hook; VRC2a (mapper 22) has no cpuClock.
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
// VRC6 (mappers 24 = VRC6a, 26 = VRC6b with A0/A1 swapped).  Normalised regs:
//  $8000-$8003 16 KB PRG at $8000 (4 bits) | $C000-$C003 8 KB PRG at $C000
//  (5 bits), $E000 fixed last | $B003 bit7 PRG RAM enable (off at power-on),
//  bits 3-2 mirroring (0 V, 1 H, 2 single lower, 3 single upper) in CHR
//  mode 0 | $D000-$D003 = R0-R3, $E000-$E003 = R4-R7: 1 KB CHR banks at
//  $0000..$1C00 (mode 0) | $F000 IRQ latch (8 bit), $F001 control, $F002
//  acknowledge (same IRQ unit as VRC4).
// Expansion audio (see "Expansion audio interface" below): $9000-$9002 pulse 1,
// $A000-$A002 pulse 2, $B000-$B002 sawtooth, $9003 halt / frequency scale.
// CHR modes ($B003 bits 1-0): 0 = 8 x 1 KB (R0-R7); 1 = 4 x 2 KB (R0-R3 at
// $0000/$0800/$1000/$1800, bit 0 of the register ignored); 2/3 = R0, R1 as
// 2 KB at $0000/$0800 and R2-R5 as 1 KB at $1000-$1C00.  The mirroring field
// (bits 3-2) is applied in every mode.
// NOT implemented: CHR-ROM nametables ($B003 bit 5; needs PPU support) and the
// mode-dependent mirroring variants.
// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------
// Expansion audio interface (optional, any mapper):
//   audioClock(cpuCycles)  advance the audio unit (called from the mapper's own
//                          cpuClock hook, i.e. after every CPU instruction)
//   audioOutput()          current expansion level in the APU mixer's unit
//                          (0..1, one APU pulse at volume 15 = ~0.149); cheap,
//                          called once per CPU cycle by APU.step()
// Mappers without audioOutput cost nothing (NES.loadROM only hooks it up when
// the method exists).
// ----------------------------------------------------------------------------
const VRC6_UNIT = 0.1488 / 15;       // mixer level per VRC6 volume step (one pulse at 15 ~ one APU pulse at 15)

class Vrc6Pulse {
    constructor() { this.reset(); }
    reset() { this.reg0 = 0; this.freq = 0; this.enabled = false; this.timer = 1; this.step = 0; this.out = 0; }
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
            if (!e) this.step = 0;
            this.enabled = e;
        }
        this.update();
    }
    clock(n, shift) {
        if (!this.enabled) return;
        let t = this.timer;
        if (n < t) { this.timer = t - n; return; }
        while (n >= t) { n -= t; t = (this.freq >> shift) + 1; this.step = (this.step + 1) & 15; }
        this.timer = t - n;
        this.update();
    }
    save() { return { reg0: this.reg0, freq: this.freq, enabled: this.enabled, timer: this.timer, step: this.step }; }
    load(s) {
        s = s || {};
        this.reg0 = s.reg0 & 0xFF; this.freq = s.freq & 0xFFF; this.enabled = !!s.enabled;
        this.timer = Math.max(1, s.timer & 0x1FFF || 1); this.step = s.step & 15;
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
            if (e && !this.enabled) this.timer = this.freq + 1;
            if (!e) { this.k = 0; this.acc = 0; this.out = 0; }
            this.enabled = e;
        }
    }
    clock(n, shift) {
        if (!this.enabled) return;
        let t = this.timer;
        if (n < t) { this.timer = t - n; return; }
        while (n >= t) {
            n -= t; t = (this.freq >> shift) + 1;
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
    }

    reset() {
        this.prg16 = 0; this.prg8 = 0;
        this.chrReg.fill(0);
        this.b003 = 0;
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
        const r = this.chrReg, mode = this.b003 & 3;
        if (mode === 0) {
            for (let i = 0; i < 8; i++) this.setChr1(i, r[i]);
        } else if (mode === 1) {
            for (let i = 0; i < 4; i++) { this.setChr1(2 * i, r[i] & 0xFE); this.setChr1(2 * i + 1, r[i] | 1); }
        } else {
            for (let i = 0; i < 2; i++) { this.setChr1(2 * i, r[i] & 0xFE); this.setChr1(2 * i + 1, r[i] | 1); }
            for (let i = 0; i < 4; i++) this.setChr1(4 + i, r[2 + i]);
        }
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
                    if (!this.fourScreen) this.mirroring = [1, 0, 2, 3][(val >> 2) & 3];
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
        return { prg16: this.prg16, prg8: this.prg8, chrReg: Array.from(this.chrReg),
            b003: this.b003, irq: this.irq.save(),
            audio: { halt: this.audioHalt, shift: this.audioShift,
                p1: this.pulse1.save(), p2: this.pulse2.save(), saw: this.saw.save() } };
    }

    loadRegs(r) {
        this.prg16 = r.prg16 & 0x0F; this.prg8 = r.prg8 & 0x1F;
        for (let i = 0; i < 8; i++) this.chrReg[i] = (r.chrReg && r.chrReg[i]) & 0xFF;
        this.b003 = r.b003 & 0xFF;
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
// a logarithmic DAC (3 dB per step, 0 = silent).
// NOT implemented: hardware envelope (regs B-D; volume bit 4 is ignored).
// ----------------------------------------------------------------------------
const S5B_VOL = new Float64Array(16);
for (let i = 1; i < 16; i++) S5B_VOL[i] = 0.1488 * Math.pow(2, -(15 - i) / 2);   // top step ~ one APU pulse at 15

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
    }
    write(addr, val) {
        if (addr < 0xE000) { this.sel = val; return; }
        if (this.sel & 0xF0) return;
        const r = this.sel & 15;
        this.regs[r] = val;
        this.mix();
    }
    mix() {
        const g = this.regs, mixer = g[7];
        const noise = this.lfsr & 1;
        let sum = 0;
        for (let c = 0; c < 3; c++) {
            const tone = this.phase[c] | ((mixer >> c) & 1);
            const nz = noise | ((mixer >> (c + 3)) & 1);
            if (tone & nz) sum += S5B_VOL[g[8 + c] & 15];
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
        this.mix();
    }
    save() {
        return { sel: this.sel, regs: Array.from(this.regs), div: this.div, cnt: this.cnt.slice(),
            phase: this.phase.slice(), noiseCnt: this.noiseCnt, lfsr: this.lfsr };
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
        return { command: this.command, chrReg: Array.from(this.chrReg), prgReg: Array.from(this.prgReg),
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
//   cpuReadLow(addr)  reads of $4020-$5FFF (NES.cpuRead; -1 = open bus)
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
// assert).  The counter is advanced by the cpuClock hook (after each CPU
// instruction), so a read of $5000/$5800 sees the count at the start of the
// instruction, like the other CPU-cycle IRQ mappers here.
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
// Mixing: the wiki's emulator recommendation - sum of the channel outputs divided
// by the number of enabled channels (no channel-switching whine).  Level: the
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
        const count = ((this.ram[0x7F] >> 4) & 7) + 1;
        let sum = 0;
        for (let c = 8 - count; c < 8; c++) sum += this.out[c];
        this.level = this.disabled ? 0 : sum * this.unit / count;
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
        this.mix();
    }

    clock(n) {
        if (this.disabled) return;
        let d = this.div - n;
        while (d <= 0) { this.updateChannel(); d += 15; }
        this.div = d;
    }

    save() {
        return { addr: this.addr, autoInc: this.autoInc, cur: this.cur, div: this.div, out: Array.from(this.out) };
    }

    load(s) {
        s = s || {};
        this.addr = s.addr & 0x7F; this.autoInc = !!s.autoInc;
        this.cur = s.cur >= 0 && s.cur < 8 ? s.cur | 0 : 7;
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

    cpuReadLow(addr) {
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

    saveRegs() {
        return { prgReg: Array.from(this.prgReg), chrReg: Array.from(this.chrReg), ntReg: Array.from(this.ntReg),
            e800: this.e800, wp: this.wp, irqCounter: this.irqCounter, irqEnabled: this.irqEnabled,
            soundOff: this.audio.disabled, soundRam: Array.from(this.audio.ram), audio: this.audio.save() };
    }

    loadRegs(r) {
        for (let i = 0; i < 3; i++) this.prgReg[i] = (r.prgReg && r.prgReg[i]) & 0x3F;
        for (let i = 0; i < 8; i++) this.chrReg[i] = (r.chrReg && r.chrReg[i]) & 0xFF;
        for (let i = 0; i < 4; i++) this.ntReg[i] = (r.ntReg && r.ntReg[i]) & 0xFF;
        this.e800 = r.e800 & 0xC0; this.wp = r.wp & 0xFF;
        this.irqCounter = r.irqCounter & 0x7FFF; this.irqEnabled = !!r.irqEnabled;
        if (Array.isArray(r.soundRam) && r.soundRam.length === 128) this.audio.ram.set(r.soundRam);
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
// This core (written for this emulator, compact, not cycle exact):
//  - phase generator: 19-bit phase per operator, increment F * 2^octave * mul;
//    10-bit sine index = phase >> 9; vibrato multiplies the increment
//    (8-step triangle, 1024 samples per step = 6.07 Hz, +-13.75 cents).
//  - operators: OPL-style log-sin (256-entry quarter wave) and exp tables;
//    attenuation in 0.375 dB envelope units (TL 0.75 dB, volume 3 dB, sustain
//    level 3 dB, KSL 0/1.5/3/6 dB per octave from the OPL KSL table, tremolo
//    0..13 units = 4.875 dB triangle at 3.7 Hz); half-sine waveform option.
//  - modulation: modulator output (+-4096 full scale) is added to the
//    carrier's 10-bit phase index (8 pi at full scale); feedback adds
//    (out[n-1] + out[n-2]) >> (9 - FB), i.e. the wiki's 0..4 pi table.
//  - envelope: attack (exponential) / decay / sustain / release, rate =
//    4 * R + key scaling (KSR: octave*2 + F bit 8, else octave/2), R = 0 halts
//    the stage, rates >= 60 attack instantly; per sample the attenuation moves
//    by (4 + (rate & 3)) * 2^(rate >> 2) / 32768 units (OPL rate structure in
//    a continuous form, not the hardware's counter pattern).  Release rate:
//    5 if the channel sustain bit is set, else RR for sustained patches,
//    else 7; non-sustained patches keep decaying at RR after reaching SL.
//    Key-on restarts the phase and attacks from silence; key-off releases the
//    carrier and (unless its envelope type is "sustained") the modulator.
//  - ignored: rhythm mode / test register ($0E/$0F), the write delays.
// $E000 bit 6 (handled by Mapper85): silences the audio, clears its
// registers and the tremolo LFO (the vibrato LFO keeps its phase); register
// writes are ignored while it is set.
// Mixing level (not documented on the wiki; chosen here): a full-scale single
// channel sine (+-4096) is +-1 APU square level, i.e. twice the peak-to-peak
// of the loudest APU square.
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
const OPLL_MUL2 = [1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 20, 24, 24, 30, 30];   // 2 x multiplier
const OPLL_KSL = [0, 9, 12, 13.875, 15, 16.125, 16.875, 17.625, 18, 18.75, 19.125, 19.5, 19.875, 20.25, 20.625, 21]; // dB, octave 7, 3 dB/oct
const OPLL_KSL_SCALE = [0, 0.5, 1, 2];
const OPLL_LOGSIN = new Uint16Array(256);
const OPLL_EXP = new Uint16Array(256);
const OPLL_RATE = new Float64Array(64);
for (let i = 0; i < 256; i++) {
    OPLL_LOGSIN[i] = Math.round(-Math.log2(Math.sin((i + 0.5) * Math.PI / 512)) * 256);   // 1/256 octave units
    OPLL_EXP[i] = Math.round(4096 * Math.pow(2, -i / 256));
}
for (let r = 4; r < 64; r++) OPLL_RATE[r] = (4 + (r & 3)) * Math.pow(2, r >> 2) / 32768;
const OPLL_PM = [0, 1, 2, 1, 0, -1, -2, -1];
const OPLL_PM_UNIT = (Math.pow(2, 13.75 / 1200) - 1) / 2;
const VRC7_UNIT = APU_SQUARE_LEVEL / 4096;
const EG_ATTACK = 0, EG_DECAY = 1, EG_SUSTAIN = 2, EG_RELEASE = 3, EG_OFF = 4;

class Vrc7Audio {
    constructor() {
        this.regs = new Uint8Array(0x40);
        // per operator (2*channel = modulator, 2*channel+1 = carrier)
        this.phase = new Float64Array(12);
        this.env = new Float64Array(12);
        this.stage = new Uint8Array(12);
        // derived from the registers (refresh)
        this.inc = new Float64Array(12);
        this.base = new Int32Array(12);        // TL / volume + KSL attenuation (envelope units)
        this.ar = new Uint8Array(12); this.dr = new Uint8Array(12); this.rr = new Uint8Array(12);
        this.rel = new Uint8Array(12);         // effective release rate
        this.sl = new Uint8Array(12);
        this.flags = new Uint8Array(12);       // 1 tremolo, 2 vibrato, 4 sustained EG, 8 half-sine
        this.fbShift = new Uint8Array(6);
        this.fb1 = new Int32Array(6); this.fb2 = new Int32Array(6);
        this.pmCnt = 0;
        this.reset();
    }

    // Power-on / $E000 bit 6: registers, operators and the tremolo LFO cleared.
    reset() {
        this.regs.fill(0);
        this.sel = 0;
        this.phase.fill(0); this.env.fill(127); this.stage.fill(EG_OFF);
        this.fb1.fill(0); this.fb2.fill(0);
        this.amCnt = 0;
        this.div = 36;
        this.level = 0;
        for (let c = 0; c < 6; c++) this.refresh(c);
    }

    refresh(c) {
        const g = this.regs;
        const inst = g[0x30 + c] >> 4;
        const p = inst ? VRC7_PATCHES[inst] : g;
        const fnum = g[0x10 + c] | ((g[0x20 + c] & 1) << 8);
        const block = (g[0x20 + c] >> 1) & 7;
        const sus = (g[0x20 + c] & 0x20) !== 0;
        this.fbShift[c] = (p[3] & 7) ? 9 - (p[3] & 7) : 0;
        const kslDb = Math.max(0, OPLL_KSL[fnum >> 5] - 3 * (7 - block));
        for (let k = 0; k < 2; k++) {
            const o = 2 * c + k, b0 = p[k];
            this.inc[o] = (fnum << block) * OPLL_MUL2[b0 & 15] / 2;
            const rks = (b0 & 0x10) ? (block << 1) | (fnum >> 8) : block >> 1;
            const eff = R => R ? Math.min(63, R * 4 + rks) : 0;
            this.ar[o] = eff(p[4 + k] >> 4);
            this.dr[o] = eff(p[4 + k] & 15);
            this.rr[o] = eff(p[6 + k] & 15);
            this.sl[o] = (p[6 + k] >> 4) * 8;
            const sustained = (b0 & 0x20) !== 0;
            this.rel[o] = eff(sus ? 5 : sustained ? (p[6 + k] & 15) : 7);
            this.flags[o] = (b0 & 0x80 ? 1 : 0) | (b0 & 0x40 ? 2 : 0) | (sustained ? 4 : 0) |
                ((k === 0 ? p[3] & 0x08 : p[3] & 0x10) ? 8 : 0);
            const kslSel = k === 0 ? p[2] >> 6 : p[3] >> 6;
            const ksl = Math.floor(kslDb * OPLL_KSL_SCALE[kslSel] / 0.375);
            this.base[o] = (k === 0 ? (p[2] & 63) * 2 : (g[0x30 + c] & 15) * 8) + ksl;
        }
    }

    write(val) {
        const r = this.sel;
        if (r < 8) {
            this.regs[r] = val;
            for (let c = 0; c < 6; c++) if ((this.regs[0x30 + c] >> 4) === 0) this.refresh(c);
            return;
        }
        const c = r & 15;
        if (c > 5 || r < 0x10 || r > 0x35) return;     // only channels 0-5; rhythm/test registers ignored
        const old = this.regs[r];
        this.regs[r] = val;
        this.refresh(c);
        if ((r & 0xF0) === 0x20 && ((old ^ val) & 0x10)) {
            if (val & 0x10) this.keyOn(c); else this.keyOff(c);
        }
    }

    keyOn(c) {
        for (let o = 2 * c; o < 2 * c + 2; o++) { this.stage[o] = EG_ATTACK; this.env[o] = 127; this.phase[o] = 0; }
        this.fb1[c] = 0; this.fb2[c] = 0;
    }

    keyOff(c) {
        const m = 2 * c, car = m + 1;
        if (this.stage[car] !== EG_OFF) this.stage[car] = EG_RELEASE;
        if (!(this.flags[m] & 4) && this.stage[m] !== EG_OFF) this.stage[m] = EG_RELEASE;
    }

    envStep(o) {
        let e = this.env[o];
        switch (this.stage[o]) {
            case EG_ATTACK: {
                const r = this.ar[o];
                if (r >= 60) e = 0;
                else if (r) e -= (e + 1) * OPLL_RATE[r] / 8;
                if (e <= 0) { e = 0; this.stage[o] = EG_DECAY; }
                break;
            }
            case EG_DECAY:
                e += OPLL_RATE[this.dr[o]];
                if (e >= this.sl[o]) { e = this.sl[o]; this.stage[o] = EG_SUSTAIN; }
                break;
            case EG_SUSTAIN:
                if (!(this.flags[o] & 4)) e += OPLL_RATE[this.rr[o]];
                break;
            case EG_RELEASE:
                e += OPLL_RATE[this.rel[o]];
                break;
            default:
                return;
        }
        if (e >= 127) { e = 127; if (this.stage[o] !== EG_DECAY) this.stage[o] = EG_OFF; }
        this.env[o] = e;
    }

    opOut(o, idx, am) {
        if (this.stage[o] === EG_OFF) return 0;
        const f = this.flags[o];
        let att = (this.env[o] | 0) + this.base[o] + ((f & 1) ? am : 0);
        if (att > 127) att = 127;
        const i = idx & 1023;
        if ((i & 512) && (f & 8)) return 0;
        const q = (i & 256) ? 255 - (i & 255) : i & 255;
        const x = OPLL_LOGSIN[q] + (att << 4);
        const v = OPLL_EXP[x & 255] >> (x >> 8);
        return (i & 512) ? -v : v;
    }

    sample() {
        this.amCnt = this.amCnt >= 13439 ? 0 : this.amCnt + 1;
        const amStep = this.amCnt >> 6;                              // 0..209, 64 samples per step (3.7 Hz)
        const am = (amStep < 105 ? amStep : 209 - amStep) >> 3;       // 0..13
        this.pmCnt = (this.pmCnt + 1) & 8191;
        const pm = 1 + OPLL_PM[this.pmCnt >> 10] * OPLL_PM_UNIT;
        let sum = 0;
        for (let c = 0; c < 6; c++) {
            const m = 2 * c, car = m + 1;
            if (this.stage[m] === EG_OFF && this.stage[car] === EG_OFF) continue;
            this.envStep(m); this.envStep(car);
            let pm1 = this.phase[m] + ((this.flags[m] & 2) ? this.inc[m] * pm : this.inc[m]);
            if (pm1 >= 524288) pm1 -= 524288 * Math.floor(pm1 / 524288);
            this.phase[m] = pm1;
            let pc = this.phase[car] + ((this.flags[car] & 2) ? this.inc[car] * pm : this.inc[car]);
            if (pc >= 524288) pc -= 524288 * Math.floor(pc / 524288);
            this.phase[car] = pc;
            const sh = this.fbShift[c];
            const fb = sh ? (this.fb1[c] + this.fb2[c]) >> sh : 0;
            const mo = this.opOut(m, (pm1 >> 9) + fb, am);
            this.fb2[c] = this.fb1[c]; this.fb1[c] = mo;
            sum += this.opOut(car, (pc >> 9) + mo, am);
        }
        this.level = sum * VRC7_UNIT;
    }

    clock(n) {
        let d = this.div - n;
        while (d <= 0) { this.sample(); d += 36; }
        this.div = d;
    }

    save() {
        return { regs: Array.from(this.regs), sel: this.sel, phase: Array.from(this.phase), env: Array.from(this.env),
            stage: Array.from(this.stage), fb1: Array.from(this.fb1), fb2: Array.from(this.fb2),
            amCnt: this.amCnt, pmCnt: this.pmCnt, div: this.div, level: this.level };
    }

    load(s) {
        this.reset();
        if (!s) return;
        for (let i = 0; i < 0x40; i++) this.regs[i] = (s.regs && s.regs[i]) & 0xFF;
        this.sel = s.sel & 0xFF;
        for (let o = 0; o < 12; o++) {
            this.phase[o] = Math.min(524287, Math.max(0, +(s.phase && s.phase[o]) || 0));
            const e = +(s.env && s.env[o]);
            this.env[o] = e >= 0 && e <= 127 ? e : 127;
            const st = s.stage && s.stage[o];
            this.stage[o] = st >= 0 && st <= EG_OFF ? st : EG_OFF;
        }
        for (let c = 0; c < 6; c++) { this.fb1[c] = (s.fb1 && s.fb1[c]) | 0; this.fb2[c] = (s.fb2 && s.fb2[c]) | 0; this.refresh(c); }
        this.amCnt = (s.amCnt >= 0 && s.amCnt < 13440) ? s.amCnt | 0 : 0;
        this.pmCnt = (s.pmCnt | 0) & 8191;
        this.div = (s.div >= 1 && s.div <= 36) ? s.div | 0 : 36;
        this.level = +s.level || 0;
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

    cpuClock(cycles) { this.irq.clock(cycles); this.audioClock(cycles); }

    saveRegs() {
        return { prgReg: Array.from(this.prgReg), chrReg: Array.from(this.chrReg), ctrl: this.ctrl, irq: this.irq.save(),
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
