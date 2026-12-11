// ============================================================================
// NES - Main emulator class
// ============================================================================
class NES {
    constructor() {
        this.cpu = new CPU(this);
        this.ppu = new PPU(this);
        this.apu = new APU(this);
        this.mapper = new Mapper(this);
        this.controller1 = new Controller();
        this.controller2 = new Controller();

        this.ram = new Uint8Array(2048);
        this.cpu.ram = this.ram;
        // The PPU runs lazily: ppuLag = dots the PPU is behind the start of the
        // current CPU step (negative after a mid-instruction sync). It is caught
        // up when the lag reaches ppuDeadline (next NMI / IRQ relevant dot) and
        // before every PPU register access, OAM DMA and mapper register write.
        this.ppuLag = 0;
        this.ppuDeadline = 0;
        this.running = false;
        this.paused = false;
    }

    reset() {
        this.ram.fill(0);
        this.ppuLag = 0;
        this.ppuDeadline = 0;
        this.cpu.reset();
        this.ppu.reset();
        this.apu.reset();
    }

    loadROM(data) {
        const header = new Uint8Array(data.slice(0, 16));

        // Check for NES header
        if (header[0] !== 0x4E || header[1] !== 0x45 ||
            header[2] !== 0x53 || header[3] !== 0x1A) {
            throw new Error('Invalid NES file');
        }

        const prgSize = header[4] * 16384;
        const chrSize = header[5] * 8192;
        const flags6 = header[6];
        const flags7 = header[7];

        const hasTrainer = !!(flags6 & 0x04);
        // 0=horizontal, 1=vertical, 4=four-screen (cartridge provides extra nametable RAM)
        const fourScreen = !!(flags6 & 0x08);
        const mirroring = fourScreen ? 4 : (flags6 & 0x01) ? 1 : 0;

        let offset = 16;
        if (hasTrainer) offset += 512;

        const prgRom = new Uint8Array(data.slice(offset, offset + prgSize));
        const chrRom = chrSize > 0 ?
            new Uint8Array(data.slice(offset + prgSize, offset + prgSize + chrSize)) :
            new Uint8Array(0);

        const mapperNum = (flags6 >> 4) | (flags7 & 0xF0);

        // Create appropriate mapper based on mapper number
        switch (mapperNum) {
            case 0:
                this.mapper = new Mapper(this);
                break;
            case 1:
                this.mapper = new Mapper1(this);
                break;
            case 2:
                this.mapper = new Mapper2(this);
                break;
            case 3:
                this.mapper = new Mapper3(this);
                break;
            case 4:
                this.mapper = new Mapper4(this);
                break;
            case 7:
                this.mapper = new Mapper7(this);
                break;
            case 9:
                this.mapper = new Mapper9(this);
                break;
            case 66:
                this.mapper = new Mapper66(this);
                break;
            case 71:
                this.mapper = new Mapper71(this);
                break;
            case 11:
                this.mapper = new Mapper11(this);
                break;
            case 34:
                this.mapper = new Mapper34(this);
                break;
            case 87:
                this.mapper = new Mapper87(this);
                break;
            case 206:
                this.mapper = new Mapper206(this);
                break;
            default:
                console.warn(`Mapper ${mapperNum} not supported, using NROM fallback`);
                this.mapper = new Mapper(this);
        }

        this.mapper.load(prgRom, chrRom, mirroring, fourScreen);
        // Cartridge has battery-backed PRG RAM ($6000-$7FFF) that should persist
        this.mapper.battery = !!(flags6 & 0x02);
        this.reset();

        return {
            prgSize: prgSize,
            chrSize: chrSize,
            mapper: mapperNum,
            mirroring: mirroring === 4 ? 'Four-screen' : mirroring ? 'Vertical' : 'Horizontal'
        };
    }

    // Run the PPU up to the CPU cycle on which the current bus access
    // happens, so register reads/writes see (and act at) the right dot.
    syncPPU() {
        const t = this.ppuLag + this.cpu.accessCycleOffset() * 3;
        if (t > 0) {
            this.ppu.run(t);
            this.ppuLag -= t;
        }
    }

    cpuRead(addr) {
        addr &= 0xFFFF;
        if (addr < 0x2000) {
            return this.ram[addr & 0x7FF];
        } else if (addr >= 0x4020) {
            return this.mapper.cpuRead(addr);
        } else if (addr < 0x4000) {
            this.syncPPU();
            const val = this.ppu.readRegister(0x2000 + (addr & 7));
            this.ppuDeadline = this.ppu.dotsToNextEvent();
            return val;
        } else if (addr === 0x4015) {
            return this.apu.readStatus();
        } else if (addr === 0x4016) {
            // Upper bits are open bus (normally $40 from the address high byte)
            return ((addr >> 8) & 0xE0) | this.controller1.read();
        } else if (addr === 0x4017) {
            return ((addr >> 8) & 0xE0) | this.controller2.read();
        }
        // Unmapped: open bus, approximated by the high byte of the address
        // (the last value on the bus for absolute addressing)
        return addr >> 8;
    }

    cpuWrite(addr, val) {
        addr &= 0xFFFF;
        if (addr < 0x2000) {
            this.ram[addr & 0x7FF] = val;
        } else if (addr >= 0x4020) {
            // Bank switches / mirroring changes act at the write cycle
            if (addr >= 0x8000 || addr < 0x6000) {
                this.syncPPU();
                this.mapper.cpuWrite(addr, val);
                this.ppuDeadline = this.ppu.dotsToNextEvent();
            } else {
                this.mapper.cpuWrite(addr, val);
            }
        } else if (addr < 0x4000) {
            this.syncPPU();
            this.ppu.writeRegister(0x2000 + (addr & 7), val);
            this.ppuDeadline = this.ppu.dotsToNextEvent();
        } else if (addr < 0x4014) {
            this.apu.writeRegister(addr, val);
        } else if (addr === 0x4014) {
            // OAM DMA
            this.syncPPU();
            const page = val << 8;
            for (let i = 0; i < 256; i++) {
                this.ppu.oam[this.ppu.oamAddr] = this.cpuRead(page + i);
                this.ppu.oamAddr = (this.ppu.oamAddr + 1) & 0xFF;
            }
            this.cpu.stallCycles += 513 + (this.cpu.cycles & 1);
        } else if (addr === 0x4015 || addr === 0x4017) {
            this.apu.writeRegister(addr, val);
        } else if (addr === 0x4016) {
            this.controller1.write(val);
            this.controller2.write(val);
        }
    }

    // Runs until the PPU completes a frame (start of vblank, scanline 241)
    // and returns the frame buffer.
    stepFrame() {
        const cpu = this.cpu, ppu = this.ppu, apu = this.apu;
        let cycles = 0;
        ppu.frameReady = false;

        while (!ppu.frameReady && cycles < 60000) {
            const cpuCycles = cpu.step();
            cycles += cpuCycles;

            // PPU runs at 3x CPU clock; catch it up once an event is due
            const lag = this.ppuLag + cpuCycles * 3;
            if (lag >= this.ppuDeadline) {
                ppu.run(lag);
                this.ppuLag = 0;
                this.ppuDeadline = ppu.dotsToNextEvent();
            } else {
                this.ppuLag = lag;
            }

            // APU runs at CPU clock rate (frame counter is handled internally)
            for (let i = 0; i < cpuCycles; i++) {
                apu.step();
            }
        }
        ppu.frameReady = false;

        return ppu.frameBuffer;
    }

    saveState() {
        return {
            ram: Array.from(this.ram),
            cpu: this.cpu.saveState(),
            ppu: this.ppu.saveState(),
            apu: this.apu.saveState(),
            mapper: this.mapper && this.mapper.saveState ? this.mapper.saveState() : null
        };
    }

    loadState(state) {
        if (!state) return;
        this.ram.set(state.ram);
        this.ppuLag = 0;
        this.ppuDeadline = 0;
        this.cpu.loadState(state.cpu);
        this.ppu.loadState(state.ppu);
        this.apu.loadState(state.apu);
        if (this.mapper && this.mapper.loadState && state.mapper) {
            this.mapper.loadState(state.mapper);
        }
    }
}
