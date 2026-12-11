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

Object.assign(MAPPER_CLASSES, {
    10: Mapper10,
    21: Mapper21,
    22: Mapper22,
    23: Mapper23,
    24: Mapper24,
    25: Mapper25,
    26: Mapper26,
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
//  $4023 bit0 disk I/O enable (0: $4025 := $06, timer + transfer IRQs off and
//        acknowledged, $4026 := $7F), bit1 sound enable (0: audio reset)
//  $4024 write data (acks the byte-transfer flag / IRQ)
//  $4025 bit0 scan (0 = reset), bit1 motor (1 = stop), bit2 1 = read / 0 = write,
//        bit3 mirroring (1 = horizontal), bit4 CRC transfer, bit5 always 1,
//        bit6 CRC/transfer enable (0 resets CRC and the gap detector), bit7 IRQ
//        on byte transfer.  Writing it acknowledges the transfer IRQ.
//  $4026 external connector output
//  $4030 status: bit0 timer IRQ, bit3 = $4025.3, bit4 CRC error, bit6 end of
//        head, bit7 byte transfer flag.  Reading acks the timer IRQ only.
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
// Disk: each side (65500 bytes in the .fds image, no gaps / CRCs) is turned
// into the byte stream the drive delivers: 28300 bits of gap (3537 zero
// bytes), then per block a start mark $80, the block, its CRC-16/KERMIT
// (over start mark + block, little endian) and a 976-bit gap (122 zero
// bytes); the rest of the side is zero.  One byte passes the head every
// 1792 master clocks = 149 1/3 CPU cycles.  Drive model (simplified):
// running = disk inserted && scan (bit0) && motor (bit1 = 0).  When the drive
// starts running the head needs FDS_SPINUP cycles to reach the start of the
// side (ready flag 0 from then on), then the stream passes byte by byte; at
// its end the ready flag goes back to 1 and $4030 bit 6 is set; any stop
// returns the head to the start.  Read mode with $4025 bit6 = 1 waits for the
// first non-zero byte (the start mark, no transfer) and then sets the
// transfer flag for every byte; the CRC accumulator covers start mark, data
// and the two CRC bytes, $4030 bit 4 is set if it is non-zero after the
// second CRC byte.  Write mode sets the transfer flag every byte and writes
// $4024 (bit6 = 1) or $00 (bit6 = 0); with $4025 bit 4 set it writes the CRC
// of the block written since the last start mark instead.  Writes change the
// in-memory stream of the side (getDiskChanges / getDiskImage export them).
// NOT emulated: the DRAM refresh watchdog IRQ ($4030 bit 1), $4025 bit 5 = 0
// effects, bit-level misalignment, exact head-return timing.
// ============================================================================
const FDS_SIDE_SIZE = 65500;
const FDS_LEAD_GAP = 3537;            // 28300 bits of gap before the first block
const FDS_BLOCK_GAP = 122;            // 976 bits between blocks
const FDS_STREAM_MIN = 81920;         // bytes per side in the stream (~6.8 s per pass, room for appended files)
const FDS_BYTE_THIRDS = 448;          // 149 1/3 CPU cycles per byte, in thirds of a cycle
const FDS_SPINUP = 50000;             // CPU cycles from motor start until the head is at the start of the side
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
//  $4082/$4083 12-bit wave pitch; $4083 bit7 halts the wave (accumulator reset),
//      bit6 stops both envelopes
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
// NOT emulated: 4x envelope speed with $4083 bit 7, the delayed first mod tick
// after $4087 bit 7, $4091/$4093-$4097 reads.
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
        // envelopes
        if (!(this.r4083 & 0x40) && this.envSpeed !== 0) {
            if (!(this.volCtl & 0x80)) {
                let t = this.volTimer - n;
                while (t <= 0) {
                    t += this.envPeriod(this.volCtl);
                    if (this.volCtl & 0x40) { if (this.volGain < 32) this.volGain++; } else if (this.volGain > 0) this.volGain--;
                }
                this.volTimer = t;
            }
            if (!(this.modCtl & 0x80)) {
                let t = this.modTimer - n;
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
        }
        if (!this.waveWrite) this.sample = this.wave[this.wavePos];
        const target = this.sample * this.curVol * FDS_MASTER_VOL[this.master] * FDS_AUDIO_SCALE;
        const lv = this.level, diff = target - lv;
        if (diff !== 0) this.level = (diff > 1e-7 || diff < -1e-7) ? lv + diff * FDS_LOWPASS : target;
    }

    save() {
        const s = {};
        for (const k of FdsAudio.KEYS) s[k] = this[k];
        s.wave = fdsToB64(this.wave); s.modTable = Array.from(this.modTable);
        return s;
    }

    load(s) {
        this.reset();
        if (!s) return;
        for (const k of FdsAudio.KEYS) if (typeof s[k] === 'number') this[k] = s[k];
        const w = fdsFromB64(s.wave);
        if (w && w.length === 64) this.wave.set(w);
        if (Array.isArray(s.modTable)) for (let i = 0; i < 32; i++) this.modTable[i] = s.modTable[i] & 7;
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
        this.reset();
        this.updateBanks();
        this.side = 0;                                 // disk 1 side A inserted at power-on
    }

    reset() {
        this.clock = 0;            // CPU cycle up to which timer / drive / audio have run
        this.newIrqAt = Infinity;  // earliest IRQ assertion cycle since the last cpuClock
        this.timerReload = 0; this.timerCounter = 0; this.timerCtl = 0; this.timerOn = false;
        this.timerIrq = false; this.diskIrq = false;
        this.r4023 = 0; this.ctrl = 0x06; this.ext = 0x7F; this.writeData = 0; this.readData = 0;
        this.transfer = false; this.badCrc = false; this.crc = 0; this.crcCount = 0;
        this.gapEnded = false; this.wBlock = -1; this.wInBlock = false;
        this.side = -1; this.pendingSide = -1; this.insertDelay = 0;
        this.pos = 0; this.running = false; this.scanning = false; this.atEnd = false;
        this.spinup = FDS_SPINUP; this.byteTimer = FDS_BYTE_THIRDS; this.crcOut = 0;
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
        if (addr >= 0x6000) return this.prgRam[addr - 0x6000];
        return this.ioRead(addr);
    }

    cpuWrite(addr, val) {
        if (addr >= 0x6000) { if (addr < 0xE000) this.prgRam[addr - 0x6000] = val; return; }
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
                    this.ctrl = 0x06; this.ext = 0x7F;
                    this.applyCtrl();
                    this.updateIrq();
                }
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
                const v = (this.timerIrq ? 1 : 0) | (this.ctrl & 0x08) | (this.badCrc ? 0x10 : 0) |
                    (this.atEnd ? 0x40 : 0) | (this.transfer ? 0x80 : 0) | (bus & 0x24);
                if (this.timerIrq) { this.timerIrq = false; this.updateIrq(); }
                return v;
            }
            if (addr === 0x4031) {
                this.transfer = false; this.diskIrq = false; this.updateIrq();
                return this.readData;
            }
            if (addr === 0x4032) {
                const none = this.side < 0;
                return (bus & 0xF8) | (none ? 1 : 0) | ((none || !this.scanning || this.atEnd) ? 2 : 0) |
                    ((none || this.writeProtect) ? 4 : 0);
            }
            return (this.ext & 0x7F) | ((this.ctrl & 2) ? 0 : 0x80);   // $4033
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

    // After every CPU instruction (nes.js stepFrame).  An IRQ that this mapper asserted at a
    // cycle before the instruction's interrupt poll (end of the second-to-last cycle) is
    // taken after this instruction, as on hardware (cpu.js polls before cpuClock runs).
    cpuClock() {
        const cpu = this.nes.cpu, end = cpu.cycles;
        this.advance(end);
        if (this.newIrqAt !== Infinity) {
            if (this.newIrqAt <= end - 2 && cpu.irqLine !== 0 && cpu.intPending === 0 && !cpu.irqInhibit) cpu.intPending = 1;
            this.newIrqAt = Infinity;
        }
    }

    // Ticks of the CPU cycles clock .. to-1
    advance(to) {
        const start = this.clock;
        const n = to - start;
        if (n <= 0) { if (n < 0) this.clock = to; return; }
        this.clock = to;
        if (this.timerOn) this.clockTimer(start, n);
        if (this.insertDelay > 0 && (this.insertDelay -= n) <= 0) {
            this.insertDelay = 0; this.side = this.pendingSide; this.pendingSide = -1;
            this.applyCtrl();
        }
        if (this.running) this.clockDisk(start, n);
        if (this.r4023 & 2) this.audioClock(n);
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

    raiseIrq(at) {
        if (at < this.newIrqAt) this.newIrqAt = at;
        this.updateIrq();
    }

    updateIrq() {
        const cpu = this.nes && this.nes.cpu;
        if (cpu) cpu.setIRQ(IRQ_MAPPER, this.timerIrq || this.diskIrq);
    }

    // ---- drive ----
    applyCtrl() {
        this.mirroring = (this.ctrl & 0x08) ? 0 : 1;
        const run = this.side >= 0 && (this.ctrl & 1) !== 0 && (this.ctrl & 2) === 0;
        if (!run) this.headStop();
        this.running = run;
        if (!(this.ctrl & 0x40)) { this.gapEnded = false; this.crc = 0; this.crcCount = 0; this.badCrc = false; this.wInBlock = false; }
        if (!(this.ctrl & 0x10)) this.crcCount = 0;
    }

    headStop() {
        this.running = false; this.scanning = false; this.atEnd = false;
        this.pos = 0; this.spinup = FDS_SPINUP; this.byteTimer = FDS_BYTE_THIRDS;
    }

    clockDisk(start, n) {
        if (!this.scanning) {
            if (n < this.spinup) { this.spinup -= n; return; }
            start += this.spinup; n -= this.spinup;
            this.spinup = 0;
            this.scanning = true; this.pos = 0; this.byteTimer = FDS_BYTE_THIRDS;
        }
        let t = this.byteTimer - 3 * n;
        while (t <= 0) {
            // the byte completes in the cycle where the countdown reached 0
            this.diskByte(start + n - 1 - ((-t / 3) | 0));
            t += FDS_BYTE_THIRDS;
        }
        this.byteTimer = t;
    }

    diskByte(at) {
        const s = this.streams[this.side];
        const ctrl = this.ctrl;
        const inside = this.pos < s.length;
        if (ctrl & 0x04) {                             // read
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
                if (s[this.pos] !== out) { s[this.pos] = out; }
                this.diskWrites++;
            }
        }
        if (inside) {
            this.pos++;
            if (this.pos >= s.length) this.atEnd = true;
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
        return true;
    }

    // ---- savestate: RAM as base64, disk as a diff (a few hundred bytes unless the game wrote a lot) ----
    saveRegs() {
        const r = {};
        for (const k of MapperFDS.STATE_KEYS) r[k] = this[k];
        r.audio = this.audio.save();
        return r;
    }

    saveState() {
        return { mapper: this.id, ram: fdsToB64(this.prgRam), chr: fdsToB64(this.chrRam), mirroring: this.mirroring,
            sides: this.streams.length, regs: this.saveRegs(), disk: this.getDiskChanges() };
    }

    loadState(s) {
        if (!s || s.mapper !== this.id || s.sides !== this.streams.length) return false;
        const ram = fdsFromB64(s.ram), chr = fdsFromB64(s.chr);
        if (!ram || ram.length !== this.prgRam.length || !chr || chr.length !== this.chrRam.length) return false;
        if (!this.setDiskChanges(s.disk || null)) return false;
        this.prgRam.set(ram);
        this.chrRam.set(chr);
        const r = s.regs || {};
        for (const k of MapperFDS.STATE_KEYS) {
            const v = r[k];
            if (typeof v === typeof this[k]) this[k] = v;
        }
        if (this.side >= this.streams.length) this.side = -1;
        if (this.pendingSide >= this.streams.length) this.pendingSide = -1;
        this.newIrqAt = Infinity;
        this.mirroring = (this.ctrl & 0x08) ? 0 : 1;
        this.audio.load(r.audio);
        this.updateIrq();
        return true;
    }
}
MapperFDS.STATE_KEYS = ['clock', 'timerReload', 'timerCounter', 'timerCtl', 'timerOn', 'timerIrq', 'diskIrq',
    'r4023', 'ctrl', 'ext', 'writeData', 'readData', 'transfer', 'badCrc', 'crc', 'crcCount', 'crcOut',
    'gapEnded', 'wBlock', 'wInBlock', 'side', 'pendingSide', 'insertDelay', 'pos', 'running', 'scanning',
    'atEnd', 'spinup', 'byteTimer', 'diskWrites'];
MAPPER_CLASSES[20] = MapperFDS;
