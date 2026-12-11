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

    // Called by the PPU once per rendered scanline (A12 rise equivalent)
    scanlineClock() {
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
    constructor(nes) { super(nes); this.id = 206; }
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
    scanlineClock() {}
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
