// ============================================================================
// Mapper - Cartridge memory mapping
// ============================================================================
class Mapper {
    constructor(nes) {
        this.nes = nes;
        this.prgRom = null;
        this.chrRom = null;
        this.prgRam = new Uint8Array(8192);
        this.chrRam = new Uint8Array(8192);
        this.mirroring = 0;
    }

    load(prgRom, chrRom, mirroring) {
        this.prgRom = prgRom;
        this.chrRom = chrRom.length > 0 ? chrRom : null;
        this.mirroring = mirroring;
    }

    cpuRead(addr) {
        if (addr >= 0x6000 && addr < 0x8000) {
            return this.prgRam[addr - 0x6000];
        } else if (addr >= 0x8000 && this.prgRom) {
            // NROM: 16KB or 32KB PRG-ROM
            if (this.prgRom.length <= 16384) {
                return this.prgRom[(addr - 0x8000) & 0x3FFF];
            } else {
                return this.prgRom[(addr - 0x8000) & 0x7FFF];
            }
        }
        return 0;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x6000 && addr < 0x8000) {
            this.prgRam[addr - 0x6000] = val;
        }
    }

    ppuRead(addr) {
        if (this.chrRom) {
            return this.chrRom[addr & 0x1FFF];
        } else {
            return this.chrRam[addr & 0x1FFF];
        }
    }

    ppuWrite(addr, val) {
        if (!this.chrRom) {
            this.chrRam[addr & 0x1FFF] = val;
        }
    }

    saveState() {
        return {
            prgRam: Array.from(this.prgRam),
            chrRam: Array.from(this.chrRam),
            mirroring: this.mirroring
        };
    }

    loadState(state) {
        this.prgRam.set(state.prgRam);
        this.chrRam.set(state.chrRam);
        this.mirroring = state.mirroring;
    }
}

// ============================================================================
// Mapper 1 (MMC1) - Used by Zelda, Zelda 2, Metroid, Final Fantasy, etc.
// ============================================================================
class Mapper1 {
    constructor(nes) {
        this.nes = nes;
        this.prgRom = null;
        this.chrRom = null;
        this.prgRam = new Uint8Array(8192);
        this.chrRam = new Uint8Array(8192);
        this.mirroring = 0;

        // Shift register for serial writes
        this.shiftRegister = 0x10;  // 5th bit set = empty
        this.shiftCount = 0;

        // Control register ($8000-$9FFF)
        this.control = 0x0C;  // Default: 16KB PRG mode, fixed last bank

        // CHR bank registers
        this.chrBank0 = 0;    // $A000-$BFFF
        this.chrBank1 = 0;    // $C000-$DFFF

        // PRG bank register
        this.prgBank = 0;     // $E000-$FFFF

        this.prgBankCount = 0;
        this.chrBankCount = 0;
    }

    load(prgRom, chrRom, mirroring) {
        this.prgRom = prgRom;
        this.chrRom = chrRom.length > 0 ? chrRom : null;
        this.mirroring = mirroring;
        this.prgBankCount = Math.floor(prgRom.length / 16384);  // 16KB banks
        this.chrBankCount = chrRom.length > 0 ? Math.floor(chrRom.length / 4096) : 0;  // 4KB banks

        // Reset to default state
        this.shiftRegister = 0x10;
        this.shiftCount = 0;
        this.control = 0x0C;
        this.chrBank0 = 0;
        this.chrBank1 = 0;
        this.prgBank = 0;
    }

    cpuRead(addr) {
        if (addr >= 0x6000 && addr < 0x8000) {
            // PRG RAM
            return this.prgRam[addr - 0x6000];
        } else if (addr >= 0x8000) {
            // PRG ROM
            const prgMode = (this.control >> 2) & 3;
            let bank;
            let offset;

            if (prgMode <= 1) {
                // 32KB mode - ignore low bit of bank number
                bank = (this.prgBank & 0x0E) >> 1;
                offset = addr - 0x8000;
                return this.prgRom[(bank * 32768 + offset) % this.prgRom.length];
            } else if (prgMode === 2) {
                // Fix first bank at $8000, switch $C000
                if (addr < 0xC000) {
                    bank = 0;
                    offset = addr - 0x8000;
                } else {
                    bank = this.prgBank & 0x0F;
                    offset = addr - 0xC000;
                }
                return this.prgRom[(bank * 16384 + offset) % this.prgRom.length];
            } else {
                // Fix last bank at $C000, switch $8000
                if (addr < 0xC000) {
                    bank = this.prgBank & 0x0F;
                    offset = addr - 0x8000;
                } else {
                    bank = this.prgBankCount - 1;
                    offset = addr - 0xC000;
                }
                return this.prgRom[(bank * 16384 + offset) % this.prgRom.length];
            }
        }
        return 0;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x6000 && addr < 0x8000) {
            // PRG RAM
            this.prgRam[addr - 0x6000] = val;
        } else if (addr >= 0x8000) {
            // MMC1 serial interface
            if (val & 0x80) {
                // Reset shift register
                this.shiftRegister = 0x10;
                this.shiftCount = 0;
                this.control |= 0x0C;  // Set PRG mode to 3
            } else {
                // Shift in bit
                this.shiftRegister = ((val & 1) << 4) | (this.shiftRegister >> 1);
                this.shiftCount++;

                if (this.shiftCount === 5) {
                    // Write to internal register based on address
                    const reg = (addr >> 13) & 3;
                    const value = this.shiftRegister & 0x1F;

                    switch (reg) {
                        case 0: // Control ($8000-$9FFF)
                            this.control = value;
                            // Update mirroring
                            switch (value & 3) {
                                case 0: this.mirroring = 2; break; // One-screen lower
                                case 1: this.mirroring = 3; break; // One-screen upper
                                case 2: this.mirroring = 1; break; // Vertical
                                case 3: this.mirroring = 0; break; // Horizontal
                            }
                            break;
                        case 1: // CHR bank 0 ($A000-$BFFF)
                            this.chrBank0 = value;
                            break;
                        case 2: // CHR bank 1 ($C000-$DFFF)
                            this.chrBank1 = value;
                            break;
                        case 3: // PRG bank ($E000-$FFFF)
                            this.prgBank = value;
                            break;
                    }

                    // Reset shift register
                    this.shiftRegister = 0x10;
                    this.shiftCount = 0;
                }
            }
        }
    }

    ppuRead(addr) {
        if (addr < 0x2000) {
            if (this.chrRom) {
                const chrMode = (this.control >> 4) & 1;
                let bank;

                if (chrMode === 0) {
                    // 8KB mode
                    bank = (this.chrBank0 & 0x1E) >> 1;
                    return this.chrRom[(bank * 8192 + addr) % this.chrRom.length];
                } else {
                    // 4KB mode
                    if (addr < 0x1000) {
                        bank = this.chrBank0;
                    } else {
                        bank = this.chrBank1;
                    }
                    const offset = addr & 0x0FFF;
                    return this.chrRom[(bank * 4096 + offset) % this.chrRom.length];
                }
            } else {
                return this.chrRam[addr & 0x1FFF];
            }
        }
        return 0;
    }

    ppuWrite(addr, val) {
        if (addr < 0x2000 && !this.chrRom) {
            this.chrRam[addr & 0x1FFF] = val;
        }
    }

    saveState() {
        return {
            base: {
                prgRam: Array.from(this.prgRam),
                chrRam: Array.from(this.chrRam),
                mirroring: this.mirroring
            },
            shiftRegister: this.shiftRegister,
            shiftCount: this.shiftCount,
            control: this.control,
            chrBank0: this.chrBank0,
            chrBank1: this.chrBank1,
            prgBank: this.prgBank
        };
    }

    loadState(state) {
        this.prgRam.set(state.base.prgRam);
        this.chrRam.set(state.base.chrRam);
        this.mirroring = state.base.mirroring;
        this.shiftRegister = state.shiftRegister;
        this.shiftCount = state.shiftCount;
        this.control = state.control;
        this.chrBank0 = state.chrBank0;
        this.chrBank1 = state.chrBank1;
        this.prgBank = state.prgBank;
    }
}

// ============================================================================
// Mapper 2 (UNROM/UxROM) - Used by Duck Tales, Mega Man, Castlevania, etc.
// ============================================================================
class Mapper2 {
    constructor(nes) {
        this.nes = nes;
        this.prgRom = null;
        this.chrRom = null;
        this.prgRam = new Uint8Array(8192);
        this.chrRam = new Uint8Array(8192);
        this.mirroring = 0;
        this.prgBank = 0;  // Switchable bank at $8000-$BFFF
        this.prgBankCount = 0;
    }

    load(prgRom, chrRom, mirroring) {
        this.prgRom = prgRom;
        this.chrRom = chrRom.length > 0 ? chrRom : null;
        this.mirroring = mirroring;
        this.prgBank = 0;
        this.prgBankCount = Math.floor(prgRom.length / 16384);
    }

    cpuRead(addr) {
        if (addr >= 0x6000 && addr < 0x8000) {
            return this.prgRam[addr - 0x6000];
        } else if (addr >= 0x8000 && addr < 0xC000) {
            // Switchable 16KB bank at $8000-$BFFF
            const bankOffset = this.prgBank * 16384;
            return this.prgRom[bankOffset + (addr - 0x8000)];
        } else if (addr >= 0xC000) {
            // Fixed last 16KB bank at $C000-$FFFF
            const lastBankOffset = (this.prgBankCount - 1) * 16384;
            return this.prgRom[lastBankOffset + (addr - 0xC000)];
        }
        return 0;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x6000 && addr < 0x8000) {
            this.prgRam[addr - 0x6000] = val;
        } else if (addr >= 0x8000) {
            // Bank select - low bits select PRG bank
            this.prgBank = val & (this.prgBankCount - 1);
        }
    }

    ppuRead(addr) {
        if (this.chrRom) {
            return this.chrRom[addr & 0x1FFF];
        } else {
            return this.chrRam[addr & 0x1FFF];
        }
    }

    ppuWrite(addr, val) {
        if (!this.chrRom) {
            this.chrRam[addr & 0x1FFF] = val;
        }
    }

    saveState() {
        return {
            base: {
                prgRam: Array.from(this.prgRam),
                chrRam: Array.from(this.chrRam),
                mirroring: this.mirroring
            },
            prgBank: this.prgBank
        };
    }

    loadState(state) {
        this.prgRam.set(state.base.prgRam);
        this.chrRam.set(state.base.chrRam);
        this.mirroring = state.base.mirroring;
        this.prgBank = state.prgBank;
    }
}

// ============================================================================
// Mapper 4 (MMC3) - Used by Super Mario Bros. 3, Mega Man 3-6, Kirby, etc.
// ============================================================================
class Mapper4 {
    constructor(nes) {
        this.nes = nes;
        this.prgRom = null;
        this.chrRom = null;
        this.prgRam = new Uint8Array(8192);
        this.chrRam = new Uint8Array(8192);
        this.mirroring = 0;

        // Bank registers
        this.bankSelect = 0;      // $8000 - bank select register
        this.bankData = new Uint8Array(8);  // R0-R7 bank registers
        this.prgMode = 0;         // PRG ROM bank mode (bit 6 of bank select)
        this.chrMode = 0;         // CHR ROM bank mode (bit 7 of bank select)

        // PRG bank counts
        this.prgBankCount = 0;

        // IRQ
        this.irqCounter = 0;
        this.irqLatch = 0;
        this.irqEnabled = false;
        this.irqReload = false;

        // A12 tracking for IRQ clocking (needs filtering)
        this.lastA12 = 0;
        this.a12LowCycles = 0;
        this.chrBankCount = 0;
    }

    load(prgRom, chrRom, mirroring) {
        this.prgRom = prgRom;
        this.chrRom = chrRom.length > 0 ? chrRom : null;
        this.mirroring = mirroring;
        this.prgBankCount = Math.floor(prgRom.length / 8192);  // 8KB PRG banks
        this.chrBankCount = chrRom.length > 0 ? Math.floor(chrRom.length / 1024) : 0;  // 1KB CHR banks

        // Initialize bank registers to reasonable defaults
        this.bankData[0] = 0;
        this.bankData[1] = 2;
        this.bankData[2] = 4;
        this.bankData[3] = 5;
        this.bankData[4] = 6;
        this.bankData[5] = 7;
        this.bankData[6] = 0;
        this.bankData[7] = 1;

        // Reset IRQ state
        this.irqCounter = 0;
        this.irqLatch = 0;
        this.irqEnabled = false;
        this.irqReload = false;
        this.lastA12 = 0;
        this.a12LowCycles = 0;
    }

    cpuRead(addr) {
        if (addr >= 0x6000 && addr < 0x8000) {
            // PRG RAM
            return this.prgRam[addr - 0x6000];
        } else if (addr >= 0x8000) {
            // PRG ROM - 4 x 8KB banks
            const bank = this.getPrgBank(addr);
            const offset = addr & 0x1FFF;
            return this.prgRom[(bank * 8192 + offset) % this.prgRom.length];
        }
        return 0;
    }

    getPrgBank(addr) {
        const bankNum = (addr - 0x8000) >> 13;  // 0, 1, 2, or 3

        if (this.prgMode === 0) {
            // Mode 0: $8000-$9FFF swappable (R6), $C000-$DFFF fixed to second-last
            switch (bankNum) {
                case 0: return this.bankData[6] & (this.prgBankCount - 1);
                case 1: return this.bankData[7] & (this.prgBankCount - 1);
                case 2: return (this.prgBankCount - 2) & (this.prgBankCount - 1);
                case 3: return (this.prgBankCount - 1) & (this.prgBankCount - 1);
            }
        } else {
            // Mode 1: $C000-$DFFF swappable (R6), $8000-$9FFF fixed to second-last
            switch (bankNum) {
                case 0: return (this.prgBankCount - 2) & (this.prgBankCount - 1);
                case 1: return this.bankData[7] & (this.prgBankCount - 1);
                case 2: return this.bankData[6] & (this.prgBankCount - 1);
                case 3: return (this.prgBankCount - 1) & (this.prgBankCount - 1);
            }
        }
        return 0;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x6000 && addr < 0x8000) {
            // PRG RAM
            this.prgRam[addr - 0x6000] = val;
        } else if (addr >= 0x8000) {
            // MMC3 registers
            const isEven = (addr & 1) === 0;

            if (addr < 0xA000) {
                // $8000-$9FFF
                if (isEven) {
                    // Bank select
                    this.bankSelect = val & 0x07;
                    this.prgMode = (val >> 6) & 1;
                    this.chrMode = (val >> 7) & 1;
                } else {
                    // Bank data
                    this.bankData[this.bankSelect] = val;
                }
            } else if (addr < 0xC000) {
                // $A000-$BFFF
                if (isEven) {
                    // Mirroring
                    this.mirroring = (val & 1) ? 0 : 1;  // 0=horizontal, 1=vertical
                } else {
                    // PRG RAM protect (ignored for now)
                }
            } else if (addr < 0xE000) {
                // $C000-$DFFF
                if (isEven) {
                    // IRQ latch
                    this.irqLatch = val;
                } else {
                    // IRQ reload
                    this.irqReload = true;
                }
            } else {
                // $E000-$FFFF
                if (isEven) {
                    // IRQ disable
                    this.irqEnabled = false;
                    this.nes.cpu.irqPending = false;  // Acknowledge IRQ
                } else {
                    // IRQ enable
                    this.irqEnabled = true;
                }
            }
        }
    }

    ppuRead(addr) {
        this.clockIRQCounter(addr);

        if (addr < 0x2000) {
            if (this.chrRom) {
                const bank = this.getChrBank(addr);
                const offset = addr & 0x03FF;  // 1KB offset
                return this.chrRom[(bank * 1024 + offset) % this.chrRom.length];
            } else {
                return this.chrRam[addr & 0x1FFF];
            }
        }
        return 0;
    }

    getChrBank(addr) {
        const bankNum = addr >> 10;  // 0-7 for 1KB banks

        if (this.chrMode === 0) {
            // Mode 0: 2KB at $0000, $0800; 1KB at $1000-$1C00
            switch (bankNum) {
                case 0: return (this.bankData[0] & 0xFE);
                case 1: return (this.bankData[0] & 0xFE) + 1;
                case 2: return (this.bankData[1] & 0xFE);
                case 3: return (this.bankData[1] & 0xFE) + 1;
                case 4: return this.bankData[2];
                case 5: return this.bankData[3];
                case 6: return this.bankData[4];
                case 7: return this.bankData[5];
            }
        } else {
            // Mode 1: 1KB at $0000-$0C00; 2KB at $1000, $1800
            switch (bankNum) {
                case 0: return this.bankData[2];
                case 1: return this.bankData[3];
                case 2: return this.bankData[4];
                case 3: return this.bankData[5];
                case 4: return (this.bankData[0] & 0xFE);
                case 5: return (this.bankData[0] & 0xFE) + 1;
                case 6: return (this.bankData[1] & 0xFE);
                case 7: return (this.bankData[1] & 0xFE) + 1;
            }
        }
        return 0;
    }

    ppuWrite(addr, val) {
        this.clockIRQCounter(addr);

        if (addr < 0x2000 && !this.chrRom) {
            this.chrRam[addr & 0x1FFF] = val;
        }
    }

    clockIRQCounter(addr) {
        // Track A12 for accurate timing, but actual clocking is done per-scanline
        this.lastA12 = (addr >> 12) & 1;
    }

    // Called at the end of each scanline (during hblank) by the PPU
    scanlineClock() {
        if (this.irqCounter === 0 || this.irqReload) {
            this.irqCounter = this.irqLatch;
        } else {
            this.irqCounter--;
        }
        this.irqReload = false;

        if (this.irqCounter === 0 && this.irqEnabled) {
            this.nes.cpu.irqPending = true;
        }
    }

    saveState() {
        return {
            base: {
                prgRam: Array.from(this.prgRam),
                chrRam: Array.from(this.chrRam),
                mirroring: this.mirroring
            },
            bankSelect: this.bankSelect,
            bankData: Array.from(this.bankData),
            prgMode: this.prgMode,
            chrMode: this.chrMode,
            irqCounter: this.irqCounter,
            irqLatch: this.irqLatch,
            irqEnabled: this.irqEnabled,
            irqReload: this.irqReload,
            lastA12: this.lastA12,
            a12LowCycles: this.a12LowCycles
        };
    }

    loadState(state) {
        this.prgRam.set(state.base.prgRam);
        this.chrRam.set(state.base.chrRam);
        this.mirroring = state.base.mirroring;
        this.bankSelect = state.bankSelect;
        this.bankData.set(state.bankData);
        this.prgMode = state.prgMode;
        this.chrMode = state.chrMode;
        this.irqCounter = state.irqCounter;
        this.irqLatch = state.irqLatch;
        this.irqEnabled = state.irqEnabled;
        this.irqReload = state.irqReload;
        this.lastA12 = state.lastA12;
        this.a12LowCycles = state.a12LowCycles;
    }
}


// ============================================================================
// Mapper 3 (CNROM) - Used by Gradius, Solomon's Key, Paperboy, etc.
// ============================================================================
class Mapper3 {
    constructor(nes) {
        this.nes = nes;
        this.prgRom = null;
        this.chrRom = null;
        this.chrRam = new Uint8Array(8192);
        this.mirroring = 0;
        this.chrBank = 0;
    }

    load(prgRom, chrRom, mirroring) {
        this.prgRom = prgRom;
        this.chrRom = chrRom.length > 0 ? chrRom : null;
        this.mirroring = mirroring;
        this.chrBank = 0;
    }

    cpuRead(addr) {
        if (addr >= 0x8000) {
            if (this.prgRom.length <= 16384) {
                return this.prgRom[(addr - 0x8000) & 0x3FFF];
            } else {
                return this.prgRom[(addr - 0x8000) & 0x7FFF];
            }
        }
        return 0;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x8000) {
            this.chrBank = val & 3;
        }
    }

    ppuRead(addr) {
        if (addr < 0x2000) {
            if (this.chrRom) {
                return this.chrRom[(this.chrBank * 8192 + addr) % this.chrRom.length];
            }
            return this.chrRam[addr];
        }
        return 0;
    }

    ppuWrite(addr, val) {
        if (addr < 0x2000 && !this.chrRom) {
            this.chrRam[addr] = val;
        }
    }

    saveState() {
        return {
            base: {
                prgRam: null, chrRam: Array.from(this.chrRam), mirroring: this.mirroring
            },
            chrBank: this.chrBank
        };
    }

    loadState(state) {
        this.chrRam.set(state.base.chrRam);
        this.mirroring = state.base.mirroring;
        this.chrBank = state.chrBank;
    }
}

// ============================================================================
// Mapper 7 (AxROM) - Used by Battletoads, Marble Madness, RC Pro-Am, etc.
// ============================================================================
class Mapper7 {
    constructor(nes) {
        this.nes = nes;
        this.prgRom = null;
        this.chrRam = new Uint8Array(8192);
        this.mirroring = 2;  // Single screen
        this.prgBank = 0;
    }

    load(prgRom, chrRom, mirroring) {
        this.prgRom = prgRom;
        this.mirroring = 2;  // Always single screen
        this.prgBank = 0;
    }

    cpuRead(addr) {
        if (addr >= 0x8000) {
            const offset = addr - 0x8000;
            return this.prgRom[(this.prgBank * 32768 + offset) % this.prgRom.length];
        }
        return 0;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x8000) {
            this.prgBank = val & 0x07;
            this.mirroring = (val & 0x10) ? 3 : 2;  // Single screen upper/lower
        }
    }

    ppuRead(addr) {
        if (addr < 0x2000) {
            return this.chrRam[addr];
        }
        return 0;
    }

    ppuWrite(addr, val) {
        if (addr < 0x2000) {
            this.chrRam[addr] = val;
        }
    }

    saveState() {
        return {
            base: { prgRam: null, chrRam: Array.from(this.chrRam), mirroring: this.mirroring },
            prgBank: this.prgBank
        };
    }

    loadState(state) {
        this.chrRam.set(state.base.chrRam);
        this.mirroring = state.base.mirroring;
        this.prgBank = state.prgBank;
    }
}

// ============================================================================
// Mapper 9 (MMC2) - Used by Punch-Out!!
// ============================================================================
class Mapper9 {
    constructor(nes) {
        this.nes = nes;
        this.prgRom = null;
        this.chrRom = null;
        this.prgRam = new Uint8Array(8192);
        this.mirroring = 0;

        this.prgBank = 0;
        this.chrBank0FD = 0;
        this.chrBank0FE = 0;
        this.chrBank1FD = 0;
        this.chrBank1FE = 0;
        this.latch0 = 0xFD;
        this.latch1 = 0xFD;
    }

    load(prgRom, chrRom, mirroring) {
        this.prgRom = prgRom;
        this.chrRom = chrRom.length > 0 ? chrRom : null;
        this.mirroring = mirroring;
        this.prgBank = 0;
        this.latch0 = 0xFD;
        this.latch1 = 0xFD;
    }

    cpuRead(addr) {
        if (addr >= 0x6000 && addr < 0x8000) {
            return this.prgRam[addr - 0x6000];
        } else if (addr >= 0x8000 && addr < 0xA000) {
            return this.prgRom[(this.prgBank * 8192 + (addr - 0x8000)) % this.prgRom.length];
        } else if (addr >= 0xA000) {
            // Last 3 banks are fixed
            const fixedOffset = this.prgRom.length - 24576 + (addr - 0xA000);
            return this.prgRom[fixedOffset % this.prgRom.length];
        }
        return 0;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x6000 && addr < 0x8000) {
            this.prgRam[addr - 0x6000] = val;
        } else if (addr >= 0xA000 && addr < 0xB000) {
            this.prgBank = val & 0x0F;
        } else if (addr >= 0xB000 && addr < 0xC000) {
            this.chrBank0FD = val & 0x1F;
        } else if (addr >= 0xC000 && addr < 0xD000) {
            this.chrBank0FE = val & 0x1F;
        } else if (addr >= 0xD000 && addr < 0xE000) {
            this.chrBank1FD = val & 0x1F;
        } else if (addr >= 0xE000 && addr < 0xF000) {
            this.chrBank1FE = val & 0x1F;
        } else if (addr >= 0xF000) {
            this.mirroring = (val & 1) ? 0 : 1;
        }
    }

    ppuRead(addr) {
        if (addr < 0x2000 && this.chrRom) {
            let bank;
            if (addr < 0x1000) {
                bank = (this.latch0 === 0xFD) ? this.chrBank0FD : this.chrBank0FE;
            } else {
                bank = (this.latch1 === 0xFD) ? this.chrBank1FD : this.chrBank1FE;
            }
            const result = this.chrRom[(bank * 4096 + (addr & 0x0FFF)) % this.chrRom.length];

            // Update latches based on tile fetched
            if (addr >= 0x0FD8 && addr <= 0x0FDF) {
                this.latch0 = 0xFD;
            } else if (addr >= 0x0FE8 && addr <= 0x0FEF) {
                this.latch0 = 0xFE;
            } else if (addr >= 0x1FD8 && addr <= 0x1FDF) {
                this.latch1 = 0xFD;
            } else if (addr >= 0x1FE8 && addr <= 0x1FEF) {
                this.latch1 = 0xFE;
            }

            return result;
        }
        return 0;
    }

    ppuWrite(addr, val) {
        // CHR ROM is read-only
    }

    saveState() {
        return {
            base: { prgRam: Array.from(this.prgRam), chrRam: null, mirroring: this.mirroring },
            prgBank: this.prgBank,
            chrBank0FD: this.chrBank0FD, chrBank0FE: this.chrBank0FE,
            chrBank1FD: this.chrBank1FD, chrBank1FE: this.chrBank1FE,
            latch0: this.latch0, latch1: this.latch1
        };
    }

    loadState(state) {
        this.prgRam.set(state.base.prgRam);
        this.mirroring = state.base.mirroring;
        this.prgBank = state.prgBank;
        this.chrBank0FD = state.chrBank0FD; this.chrBank0FE = state.chrBank0FE;
        this.chrBank1FD = state.chrBank1FD; this.chrBank1FE = state.chrBank1FE;
        this.latch0 = state.latch0; this.latch1 = state.latch1;
    }
}

// ============================================================================
// Mapper 66 (GxROM) - Used by SMB + Duck Hunt, Dragon Power, etc.
// ============================================================================
class Mapper66 {
    constructor(nes) {
        this.nes = nes;
        this.prgRom = null;
        this.chrRom = null;
        this.chrRam = new Uint8Array(8192);
        this.mirroring = 0;
        this.prgBank = 0;
        this.chrBank = 0;
    }

    load(prgRom, chrRom, mirroring) {
        this.prgRom = prgRom;
        this.chrRom = chrRom.length > 0 ? chrRom : null;
        this.mirroring = mirroring;
        this.prgBank = 0;
        this.chrBank = 0;
    }

    cpuRead(addr) {
        if (addr >= 0x8000) {
            const offset = addr - 0x8000;
            return this.prgRom[(this.prgBank * 32768 + offset) % this.prgRom.length];
        }
        return 0;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x8000) {
            this.chrBank = val & 0x03;
            this.prgBank = (val >> 4) & 0x03;
        }
    }

    ppuRead(addr) {
        if (addr < 0x2000) {
            if (this.chrRom) {
                return this.chrRom[(this.chrBank * 8192 + addr) % this.chrRom.length];
            }
            return this.chrRam[addr];
        }
        return 0;
    }

    ppuWrite(addr, val) {
        if (addr < 0x2000 && !this.chrRom) {
            this.chrRam[addr] = val;
        }
    }

    saveState() {
        return {
            base: { prgRam: null, chrRam: Array.from(this.chrRam), mirroring: this.mirroring },
            prgBank: this.prgBank, chrBank: this.chrBank
        };
    }

    loadState(state) {
        this.chrRam.set(state.base.chrRam);
        this.mirroring = state.base.mirroring;
        this.prgBank = state.prgBank;
        this.chrBank = state.chrBank;
    }
}

// ============================================================================
// Mapper 71 (Camerica/Codemasters) - Used by Micro Machines, Fire Hawk, etc.
// ============================================================================
class Mapper71 {
    constructor(nes) {
        this.nes = nes;
        this.prgRom = null;
        this.chrRam = new Uint8Array(8192);
        this.mirroring = 0;
        this.prgBank = 0;
        this.prgBankCount = 0;
    }

    load(prgRom, chrRom, mirroring) {
        this.prgRom = prgRom;
        this.mirroring = mirroring;
        this.prgBank = 0;
        this.prgBankCount = Math.floor(prgRom.length / 16384);
    }

    cpuRead(addr) {
        if (addr >= 0x8000 && addr < 0xC000) {
            return this.prgRom[(this.prgBank * 16384 + (addr - 0x8000)) % this.prgRom.length];
        } else if (addr >= 0xC000) {
            // Fixed to last bank
            const lastBank = this.prgBankCount - 1;
            return this.prgRom[(lastBank * 16384 + (addr - 0xC000)) % this.prgRom.length];
        }
        return 0;
    }

    cpuWrite(addr, val) {
        if (addr >= 0x9000 && addr < 0xA000) {
            // Mirroring (some Camerica games)
            this.mirroring = ((val >> 4) & 1) ? 2 : 3;  // Single screen
        } else if (addr >= 0xC000) {
            this.prgBank = val & 0x0F;
        }
    }

    ppuRead(addr) {
        if (addr < 0x2000) {
            return this.chrRam[addr];
        }
        return 0;
    }

    ppuWrite(addr, val) {
        if (addr < 0x2000) {
            this.chrRam[addr] = val;
        }
    }

    saveState() {
        return {
            base: { prgRam: null, chrRam: Array.from(this.chrRam), mirroring: this.mirroring },
            prgBank: this.prgBank
        };
    }

    loadState(state) {
        this.chrRam.set(state.base.chrRam);
        this.mirroring = state.base.mirroring;
        this.prgBank = state.prgBank;
    }
}
