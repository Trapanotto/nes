// ============================================================================
// CPU - 6502 Processor (Ricoh 2A03 without decimal mode)
// ============================================================================
// IRQ sources for CPU.setIRQ(mask, asserted)
const IRQ_FRAME = 1;   // APU frame counter
const IRQ_DMC = 2;     // APU DMC channel
const IRQ_MAPPER = 4;  // cartridge (e.g. MMC3 scanline counter)

// Base cycle count per opcode (without page-crossing / branch penalties).
// Used to estimate on which cycle of an instruction a bus access happens.
const CPU_CYCLES = new Uint8Array([
    7,6,2,8,3,3,5,5,3,2,2,2,4,4,6,6, 2,5,2,8,4,4,6,6,2,4,2,7,4,4,7,7,
    6,6,2,8,3,3,5,5,4,2,2,2,4,4,6,6, 2,5,2,8,4,4,6,6,2,4,2,7,4,4,7,7,
    6,6,2,8,3,3,5,5,3,2,2,2,3,4,6,6, 2,5,2,8,4,4,6,6,2,4,2,7,4,4,7,7,
    6,6,2,8,3,3,5,5,4,2,2,2,5,4,6,6, 2,5,2,8,4,4,6,6,2,4,2,7,4,4,7,7,
    2,6,2,6,3,3,3,3,2,2,2,2,4,4,4,4, 2,6,2,6,4,4,4,4,2,5,2,5,5,5,5,5,
    2,6,2,6,3,3,3,3,2,2,2,2,4,4,4,4, 2,5,2,5,4,4,4,4,2,4,2,4,4,4,4,4,
    2,6,2,8,3,3,5,5,2,2,2,2,4,4,6,6, 2,5,2,8,4,4,6,6,2,4,2,7,4,4,7,7,
    2,6,2,8,3,3,5,5,2,2,2,2,4,4,6,6, 2,5,2,8,4,4,6,6,2,4,2,7,4,4,7,7
]);

class CPU {
    constructor(nes) {
        this.nes = nes;
        // Initialize registers without reading reset vector
        this.A = 0;
        this.X = 0;
        this.Y = 0;
        this.SP = 0xFD;
        this.PC = 0;
        this.C = 0;
        this.Z = 0;
        this.I = 1;
        this.D = 0;
        this.B = 0;
        this.V = 0;
        this.N = 0;
        this.cycles = 0;
        this.stallCycles = 0;
        this.irqPending = false;
        this.irqLine = 0;
        this.nmiPending = false;
        this.irqInhibit = 1;    // I flag as seen by the interrupt poll (CLI/SEI/PLP act one instruction late)
        this.jammed = false;    // KIL/JAM opcode executed
        this.jamWarned = false;
        this.stepStart = 0;     // cycle count at the start of the current step()
        this.instrBase = 2;     // base cycle count of the current opcode
        // Internal RAM (shared with the NES object, which sets it)
        this.ram = (nes && nes.ram) ? nes.ram : new Uint8Array(2048);
    }

    reset() {
        this.A = 0;      // Accumulator
        this.X = 0;      // X Register
        this.Y = 0;      // Y Register
        this.SP = 0xFD;  // Stack Pointer
        this.PC = 0;     // Program Counter

        // Flags
        this.C = 0;  // Carry
        this.Z = 0;  // Zero
        this.I = 1;  // Interrupt Disable
        this.D = 0;  // Decimal (unused in NES)
        this.B = 0;  // Break
        this.V = 0;  // Overflow
        this.N = 0;  // Negative

        this.cycles = 0;
        this.stallCycles = 0;
        this.irqPending = false;
        this.irqLine = 0;
        this.nmiPending = false;
        this.irqInhibit = 1;
        this.jammed = false;
        this.stepStart = 0;
        this.instrBase = 2;

        // Read reset vector (only call after mapper is loaded)
        if (this.nes && this.nes.mapper && this.nes.mapper.prgRom) {
            this.PC = this.read16(0xFFFC);
        }
    }

    read(addr) {
        if (addr < 0x2000) return this.ram[addr & 0x7FF];
        if (addr >= 0x8000 && addr < 0x10000) return this.nes.mapper.cpuRead(addr);
        return this.nes.cpuRead(addr);
    }

    write(addr, val) {
        this.nes.cpuWrite(addr, val & 0xFF);
    }

    read16(addr) {
        return this.read(addr) | (this.read(addr + 1) << 8);
    }

    read16Bug(addr) {
        // JMP indirect bug - doesn't cross page boundary
        const lo = this.read(addr);
        const hi = this.read((addr & 0xFF00) | ((addr + 1) & 0xFF));
        return lo | (hi << 8);
    }

    push(val) {
        this.write(0x100 | this.SP, val);
        this.SP = (this.SP - 1) & 0xFF;
    }

    push16(val) {
        this.push((val >> 8) & 0xFF);
        this.push(val & 0xFF);
    }

    pull() {
        this.SP = (this.SP + 1) & 0xFF;
        return this.read(0x100 | this.SP);
    }

    pull16() {
        return this.pull() | (this.pull() << 8);
    }

    getFlags() {
        let flags = 0x20; // Bit 5 always set
        if (this.C) flags |= 0x01;
        if (this.Z) flags |= 0x02;
        if (this.I) flags |= 0x04;
        if (this.D) flags |= 0x08;
        if (this.B) flags |= 0x10;
        if (this.V) flags |= 0x40;
        if (this.N) flags |= 0x80;
        return flags;
    }

    setFlags(flags) {
        this.C = (flags & 0x01) ? 1 : 0;
        this.Z = (flags & 0x02) ? 1 : 0;
        this.I = (flags & 0x04) ? 1 : 0;
        this.D = (flags & 0x08) ? 1 : 0;
        this.V = (flags & 0x40) ? 1 : 0;
        this.N = (flags & 0x80) ? 1 : 0;
    }

    setZN(val) {
        this.Z = (val === 0) ? 1 : 0;
        this.N = (val & 0x80) ? 1 : 0;
    }

    pagesDiffer(a, b) {
        return (a & 0xFF00) !== (b & 0xFF00);
    }

    triggerNMI() {
        this.nmiPending = true;
    }

    // Level-triggered IRQ line shared by several sources (see IRQ_* masks).
    // A source asserts its bit and must clear it again when acknowledged.
    setIRQ(mask, asserted) {
        if (asserted) this.irqLine |= mask;
        else this.irqLine &= ~mask;
    }

    // Legacy IRQ request (kept until all sources use setIRQ). The request
    // stays pending while I is set and is cleared when the IRQ is taken.
    triggerIRQ() {
        this.irqPending = true;
    }

    handleInterrupt() {
        if (this.nmiPending) {
            this.nmiPending = false;
            this.push16(this.PC);
            this.B = 0;
            this.push(this.getFlags() & ~0x10);
            this.I = 1;
            this.PC = this.read16(0xFFFA);
            this.cycles += 7;
        } else if ((this.irqPending || this.irqLine !== 0) && !this.irqInhibit) {
            this.irqPending = false;
            this.push16(this.PC);
            this.B = 0;
            this.push(this.getFlags() & ~0x10);
            this.I = 1;
            this.PC = this.read16(0xFFFE);
            this.cycles += 7;
        }
    }

    saveState() {
        return {
            A: this.A, X: this.X, Y: this.Y, SP: this.SP, PC: this.PC,
            C: this.C, Z: this.Z, I: this.I, D: this.D, B: this.B, V: this.V, N: this.N,
            cycles: this.cycles, stallCycles: this.stallCycles,
            irqPending: this.irqPending, irqLine: this.irqLine, nmiPending: this.nmiPending,
            irqInhibit: this.irqInhibit, jammed: this.jammed
        };
    }

    loadState(state) {
        this.A = state.A; this.X = state.X; this.Y = state.Y; this.SP = state.SP; this.PC = state.PC;
        this.C = state.C; this.Z = state.Z; this.I = state.I; this.D = state.D; this.B = state.B; this.V = state.V; this.N = state.N;
        this.cycles = state.cycles; this.stallCycles = state.stallCycles;
        this.irqPending = state.irqPending; this.irqLine = state.irqLine || 0; this.nmiPending = state.nmiPending;
        this.irqInhibit = state.irqInhibit !== undefined ? state.irqInhibit : this.I;
        this.jammed = !!state.jammed;
    }

    // Executes one instruction (preceded by an interrupt sequence if one is
    // pending) and returns the CPU cycles used. A pending DMA stall is
    // returned as a whole instead.
    step() {
        if (this.stallCycles > 0) {
            const s = this.stallCycles;
            this.stallCycles = 0;
            this.cycles += s;
            return s;
        }
        if (this.jammed) {
            this.cycles += 2;
            return 2;
        }

        const startCycles = this.cycles;
        this.stepStart = startCycles;

        if (this.nmiPending || ((this.irqPending || this.irqLine !== 0) && !this.irqInhibit)) {
            this.handleInterrupt();
        }

        const opcode = this.read(this.PC);
        this.PC = (this.PC + 1) & 0xFFFF;
        this.instrBase = CPU_CYCLES[opcode];

        const prevI = this.I;
        this.executeOpcode(opcode);
        // CLI, SEI and PLP change I after the interrupt poll of their last cycle
        this.irqInhibit = (opcode === 0x58 || opcode === 0x78 || opcode === 0x28) ? prevI : this.I;

        return this.cycles - startCycles;
    }

    // CPU cycles of the current step that precede the cycle on which the
    // current bus access happens (approximation: the access is on the
    // instruction's last cycle, which holds for loads/stores to I/O).
    accessCycleOffset() {
        return this.cycles - this.stepStart + this.instrBase - 1;
    }

    // Addressing modes
    addrImmediate() { const addr = this.PC; this.PC = (addr + 1) & 0xFFFF; return addr; }
    addrZeroPage() { const pc = this.PC; this.PC = (pc + 1) & 0xFFFF; return this.read(pc); }
    addrZeroPageX() { const pc = this.PC; this.PC = (pc + 1) & 0xFFFF; return (this.read(pc) + this.X) & 0xFF; }
    addrZeroPageY() { const pc = this.PC; this.PC = (pc + 1) & 0xFFFF; return (this.read(pc) + this.Y) & 0xFF; }
    addrAbsolute() { const addr = this.read16(this.PC); this.PC = (this.PC + 2) & 0xFFFF; return addr; }
    addrAbsoluteX(checkPage = true) {
        const base = this.read16(this.PC);
        this.PC = (this.PC + 2) & 0xFFFF;
        const addr = (base + this.X) & 0xFFFF;
        if (checkPage && this.pagesDiffer(base, addr)) this.cycles++;
        return addr;
    }
    addrAbsoluteY(checkPage = true) {
        const base = this.read16(this.PC);
        this.PC = (this.PC + 2) & 0xFFFF;
        const addr = (base + this.Y) & 0xFFFF;
        if (checkPage && this.pagesDiffer(base, addr)) this.cycles++;
        return addr;
    }
    addrIndirectX() {
        const pc = this.PC;
        this.PC = (pc + 1) & 0xFFFF;
        const base = (this.read(pc) + this.X) & 0xFF;
        return this.read(base) | (this.read((base + 1) & 0xFF) << 8);
    }
    addrIndirectY(checkPage = true) {
        const pc = this.PC;
        this.PC = (pc + 1) & 0xFFFF;
        const base = this.read(pc);
        const lo = this.read(base);
        const hi = this.read((base + 1) & 0xFF);
        const baseAddr = lo | (hi << 8);
        const addr = (baseAddr + this.Y) & 0xFFFF;
        if (checkPage && this.pagesDiffer(baseAddr, addr)) this.cycles++;
        return addr;
    }

    // Branch helper
    branch(condition) {
        const offset = this.read(this.PC);
        this.PC = (this.PC + 1) & 0xFFFF;
        if (condition) {
            const oldPC = this.PC;
            this.PC = (this.PC + (offset < 128 ? offset : offset - 256)) & 0xFFFF;
            this.cycles++;
            if (this.pagesDiffer(oldPC, this.PC)) this.cycles++;
        }
    }

    // Compare helper
    compare(a, b) {
        const result = (a - b) & 0xFF;
        this.C = (a >= b) ? 1 : 0;
        this.setZN(result);
    }

    executeOpcode(op) {
        let addr, val, result;

        switch (op) {
            // LDA - Load Accumulator
            case 0xA9: this.A = this.read(this.addrImmediate()); this.setZN(this.A); this.cycles += 2; break;
            case 0xA5: this.A = this.read(this.addrZeroPage()); this.setZN(this.A); this.cycles += 3; break;
            case 0xB5: this.A = this.read(this.addrZeroPageX()); this.setZN(this.A); this.cycles += 4; break;
            case 0xAD: this.A = this.read(this.addrAbsolute()); this.setZN(this.A); this.cycles += 4; break;
            case 0xBD: this.A = this.read(this.addrAbsoluteX()); this.setZN(this.A); this.cycles += 4; break;
            case 0xB9: this.A = this.read(this.addrAbsoluteY()); this.setZN(this.A); this.cycles += 4; break;
            case 0xA1: this.A = this.read(this.addrIndirectX()); this.setZN(this.A); this.cycles += 6; break;
            case 0xB1: this.A = this.read(this.addrIndirectY()); this.setZN(this.A); this.cycles += 5; break;

            // LDX - Load X
            case 0xA2: this.X = this.read(this.addrImmediate()); this.setZN(this.X); this.cycles += 2; break;
            case 0xA6: this.X = this.read(this.addrZeroPage()); this.setZN(this.X); this.cycles += 3; break;
            case 0xB6: this.X = this.read(this.addrZeroPageY()); this.setZN(this.X); this.cycles += 4; break;
            case 0xAE: this.X = this.read(this.addrAbsolute()); this.setZN(this.X); this.cycles += 4; break;
            case 0xBE: this.X = this.read(this.addrAbsoluteY()); this.setZN(this.X); this.cycles += 4; break;

            // LDY - Load Y
            case 0xA0: this.Y = this.read(this.addrImmediate()); this.setZN(this.Y); this.cycles += 2; break;
            case 0xA4: this.Y = this.read(this.addrZeroPage()); this.setZN(this.Y); this.cycles += 3; break;
            case 0xB4: this.Y = this.read(this.addrZeroPageX()); this.setZN(this.Y); this.cycles += 4; break;
            case 0xAC: this.Y = this.read(this.addrAbsolute()); this.setZN(this.Y); this.cycles += 4; break;
            case 0xBC: this.Y = this.read(this.addrAbsoluteX()); this.setZN(this.Y); this.cycles += 4; break;

            // STA - Store Accumulator
            case 0x85: this.write(this.addrZeroPage(), this.A); this.cycles += 3; break;
            case 0x95: this.write(this.addrZeroPageX(), this.A); this.cycles += 4; break;
            case 0x8D: this.write(this.addrAbsolute(), this.A); this.cycles += 4; break;
            case 0x9D: this.write(this.addrAbsoluteX(false), this.A); this.cycles += 5; break;
            case 0x99: this.write(this.addrAbsoluteY(false), this.A); this.cycles += 5; break;
            case 0x81: this.write(this.addrIndirectX(), this.A); this.cycles += 6; break;
            case 0x91: this.write(this.addrIndirectY(false), this.A); this.cycles += 6; break;

            // STX - Store X
            case 0x86: this.write(this.addrZeroPage(), this.X); this.cycles += 3; break;
            case 0x96: this.write(this.addrZeroPageY(), this.X); this.cycles += 4; break;
            case 0x8E: this.write(this.addrAbsolute(), this.X); this.cycles += 4; break;

            // STY - Store Y
            case 0x84: this.write(this.addrZeroPage(), this.Y); this.cycles += 3; break;
            case 0x94: this.write(this.addrZeroPageX(), this.Y); this.cycles += 4; break;
            case 0x8C: this.write(this.addrAbsolute(), this.Y); this.cycles += 4; break;

            // Transfer instructions
            case 0xAA: this.X = this.A; this.setZN(this.X); this.cycles += 2; break; // TAX
            case 0xA8: this.Y = this.A; this.setZN(this.Y); this.cycles += 2; break; // TAY
            case 0xBA: this.X = this.SP; this.setZN(this.X); this.cycles += 2; break; // TSX
            case 0x8A: this.A = this.X; this.setZN(this.A); this.cycles += 2; break; // TXA
            case 0x9A: this.SP = this.X; this.cycles += 2; break; // TXS
            case 0x98: this.A = this.Y; this.setZN(this.A); this.cycles += 2; break; // TYA

            // Stack operations
            case 0x48: this.push(this.A); this.cycles += 3; break; // PHA
            case 0x08: this.push(this.getFlags() | 0x10); this.cycles += 3; break; // PHP
            case 0x68: this.A = this.pull(); this.setZN(this.A); this.cycles += 4; break; // PLA
            case 0x28: this.setFlags(this.pull()); this.cycles += 4; break; // PLP

            // ADC - Add with Carry
            case 0x69: val = this.read(this.addrImmediate()); this.adc(val); this.cycles += 2; break;
            case 0x65: val = this.read(this.addrZeroPage()); this.adc(val); this.cycles += 3; break;
            case 0x75: val = this.read(this.addrZeroPageX()); this.adc(val); this.cycles += 4; break;
            case 0x6D: val = this.read(this.addrAbsolute()); this.adc(val); this.cycles += 4; break;
            case 0x7D: val = this.read(this.addrAbsoluteX()); this.adc(val); this.cycles += 4; break;
            case 0x79: val = this.read(this.addrAbsoluteY()); this.adc(val); this.cycles += 4; break;
            case 0x61: val = this.read(this.addrIndirectX()); this.adc(val); this.cycles += 6; break;
            case 0x71: val = this.read(this.addrIndirectY()); this.adc(val); this.cycles += 5; break;

            // SBC - Subtract with Carry
            case 0xE9: val = this.read(this.addrImmediate()); this.sbc(val); this.cycles += 2; break;
            case 0xE5: val = this.read(this.addrZeroPage()); this.sbc(val); this.cycles += 3; break;
            case 0xF5: val = this.read(this.addrZeroPageX()); this.sbc(val); this.cycles += 4; break;
            case 0xED: val = this.read(this.addrAbsolute()); this.sbc(val); this.cycles += 4; break;
            case 0xFD: val = this.read(this.addrAbsoluteX()); this.sbc(val); this.cycles += 4; break;
            case 0xF9: val = this.read(this.addrAbsoluteY()); this.sbc(val); this.cycles += 4; break;
            case 0xE1: val = this.read(this.addrIndirectX()); this.sbc(val); this.cycles += 6; break;
            case 0xF1: val = this.read(this.addrIndirectY()); this.sbc(val); this.cycles += 5; break;

            // AND
            case 0x29: this.A &= this.read(this.addrImmediate()); this.setZN(this.A); this.cycles += 2; break;
            case 0x25: this.A &= this.read(this.addrZeroPage()); this.setZN(this.A); this.cycles += 3; break;
            case 0x35: this.A &= this.read(this.addrZeroPageX()); this.setZN(this.A); this.cycles += 4; break;
            case 0x2D: this.A &= this.read(this.addrAbsolute()); this.setZN(this.A); this.cycles += 4; break;
            case 0x3D: this.A &= this.read(this.addrAbsoluteX()); this.setZN(this.A); this.cycles += 4; break;
            case 0x39: this.A &= this.read(this.addrAbsoluteY()); this.setZN(this.A); this.cycles += 4; break;
            case 0x21: this.A &= this.read(this.addrIndirectX()); this.setZN(this.A); this.cycles += 6; break;
            case 0x31: this.A &= this.read(this.addrIndirectY()); this.setZN(this.A); this.cycles += 5; break;

            // EOR
            case 0x49: this.A ^= this.read(this.addrImmediate()); this.setZN(this.A); this.cycles += 2; break;
            case 0x45: this.A ^= this.read(this.addrZeroPage()); this.setZN(this.A); this.cycles += 3; break;
            case 0x55: this.A ^= this.read(this.addrZeroPageX()); this.setZN(this.A); this.cycles += 4; break;
            case 0x4D: this.A ^= this.read(this.addrAbsolute()); this.setZN(this.A); this.cycles += 4; break;
            case 0x5D: this.A ^= this.read(this.addrAbsoluteX()); this.setZN(this.A); this.cycles += 4; break;
            case 0x59: this.A ^= this.read(this.addrAbsoluteY()); this.setZN(this.A); this.cycles += 4; break;
            case 0x41: this.A ^= this.read(this.addrIndirectX()); this.setZN(this.A); this.cycles += 6; break;
            case 0x51: this.A ^= this.read(this.addrIndirectY()); this.setZN(this.A); this.cycles += 5; break;

            // ORA
            case 0x09: this.A |= this.read(this.addrImmediate()); this.setZN(this.A); this.cycles += 2; break;
            case 0x05: this.A |= this.read(this.addrZeroPage()); this.setZN(this.A); this.cycles += 3; break;
            case 0x15: this.A |= this.read(this.addrZeroPageX()); this.setZN(this.A); this.cycles += 4; break;
            case 0x0D: this.A |= this.read(this.addrAbsolute()); this.setZN(this.A); this.cycles += 4; break;
            case 0x1D: this.A |= this.read(this.addrAbsoluteX()); this.setZN(this.A); this.cycles += 4; break;
            case 0x19: this.A |= this.read(this.addrAbsoluteY()); this.setZN(this.A); this.cycles += 4; break;
            case 0x01: this.A |= this.read(this.addrIndirectX()); this.setZN(this.A); this.cycles += 6; break;
            case 0x11: this.A |= this.read(this.addrIndirectY()); this.setZN(this.A); this.cycles += 5; break;

            // CMP - Compare Accumulator
            case 0xC9: this.compare(this.A, this.read(this.addrImmediate())); this.cycles += 2; break;
            case 0xC5: this.compare(this.A, this.read(this.addrZeroPage())); this.cycles += 3; break;
            case 0xD5: this.compare(this.A, this.read(this.addrZeroPageX())); this.cycles += 4; break;
            case 0xCD: this.compare(this.A, this.read(this.addrAbsolute())); this.cycles += 4; break;
            case 0xDD: this.compare(this.A, this.read(this.addrAbsoluteX())); this.cycles += 4; break;
            case 0xD9: this.compare(this.A, this.read(this.addrAbsoluteY())); this.cycles += 4; break;
            case 0xC1: this.compare(this.A, this.read(this.addrIndirectX())); this.cycles += 6; break;
            case 0xD1: this.compare(this.A, this.read(this.addrIndirectY())); this.cycles += 5; break;

            // CPX - Compare X
            case 0xE0: this.compare(this.X, this.read(this.addrImmediate())); this.cycles += 2; break;
            case 0xE4: this.compare(this.X, this.read(this.addrZeroPage())); this.cycles += 3; break;
            case 0xEC: this.compare(this.X, this.read(this.addrAbsolute())); this.cycles += 4; break;

            // CPY - Compare Y
            case 0xC0: this.compare(this.Y, this.read(this.addrImmediate())); this.cycles += 2; break;
            case 0xC4: this.compare(this.Y, this.read(this.addrZeroPage())); this.cycles += 3; break;
            case 0xCC: this.compare(this.Y, this.read(this.addrAbsolute())); this.cycles += 4; break;

            // BIT - Bit Test
            case 0x24:
                val = this.read(this.addrZeroPage());
                this.Z = (this.A & val) === 0 ? 1 : 0;
                this.V = (val & 0x40) ? 1 : 0;
                this.N = (val & 0x80) ? 1 : 0;
                this.cycles += 3;
                break;
            case 0x2C:
                val = this.read(this.addrAbsolute());
                this.Z = (this.A & val) === 0 ? 1 : 0;
                this.V = (val & 0x40) ? 1 : 0;
                this.N = (val & 0x80) ? 1 : 0;
                this.cycles += 4;
                break;

            // INC - Increment Memory
            case 0xE6: addr = this.addrZeroPage(); val = (this.read(addr) + 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 5; break;
            case 0xF6: addr = this.addrZeroPageX(); val = (this.read(addr) + 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 6; break;
            case 0xEE: addr = this.addrAbsolute(); val = (this.read(addr) + 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 6; break;
            case 0xFE: addr = this.addrAbsoluteX(false); val = (this.read(addr) + 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 7; break;

            // INX, INY
            case 0xE8: this.X = (this.X + 1) & 0xFF; this.setZN(this.X); this.cycles += 2; break;
            case 0xC8: this.Y = (this.Y + 1) & 0xFF; this.setZN(this.Y); this.cycles += 2; break;

            // DEC - Decrement Memory
            case 0xC6: addr = this.addrZeroPage(); val = (this.read(addr) - 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 5; break;
            case 0xD6: addr = this.addrZeroPageX(); val = (this.read(addr) - 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 6; break;
            case 0xCE: addr = this.addrAbsolute(); val = (this.read(addr) - 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 6; break;
            case 0xDE: addr = this.addrAbsoluteX(false); val = (this.read(addr) - 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 7; break;

            // DEX, DEY
            case 0xCA: this.X = (this.X - 1) & 0xFF; this.setZN(this.X); this.cycles += 2; break;
            case 0x88: this.Y = (this.Y - 1) & 0xFF; this.setZN(this.Y); this.cycles += 2; break;

            // ASL - Arithmetic Shift Left
            case 0x0A: this.C = (this.A >> 7) & 1; this.A = (this.A << 1) & 0xFF; this.setZN(this.A); this.cycles += 2; break;
            case 0x06: addr = this.addrZeroPage(); val = this.read(addr); this.C = (val >> 7) & 1; val = (val << 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 5; break;
            case 0x16: addr = this.addrZeroPageX(); val = this.read(addr); this.C = (val >> 7) & 1; val = (val << 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 6; break;
            case 0x0E: addr = this.addrAbsolute(); val = this.read(addr); this.C = (val >> 7) & 1; val = (val << 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 6; break;
            case 0x1E: addr = this.addrAbsoluteX(false); val = this.read(addr); this.C = (val >> 7) & 1; val = (val << 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 7; break;

            // LSR - Logical Shift Right
            case 0x4A: this.C = this.A & 1; this.A = (this.A >> 1) & 0xFF; this.setZN(this.A); this.cycles += 2; break;
            case 0x46: addr = this.addrZeroPage(); val = this.read(addr); this.C = val & 1; val = (val >> 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 5; break;
            case 0x56: addr = this.addrZeroPageX(); val = this.read(addr); this.C = val & 1; val = (val >> 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 6; break;
            case 0x4E: addr = this.addrAbsolute(); val = this.read(addr); this.C = val & 1; val = (val >> 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 6; break;
            case 0x5E: addr = this.addrAbsoluteX(false); val = this.read(addr); this.C = val & 1; val = (val >> 1) & 0xFF; this.write(addr, val); this.setZN(val); this.cycles += 7; break;

            // ROL - Rotate Left
            case 0x2A: result = ((this.A << 1) | this.C) & 0xFF; this.C = (this.A >> 7) & 1; this.A = result; this.setZN(this.A); this.cycles += 2; break;
            case 0x26: addr = this.addrZeroPage(); val = this.read(addr); result = ((val << 1) | this.C) & 0xFF; this.C = (val >> 7) & 1; this.write(addr, result); this.setZN(result); this.cycles += 5; break;
            case 0x36: addr = this.addrZeroPageX(); val = this.read(addr); result = ((val << 1) | this.C) & 0xFF; this.C = (val >> 7) & 1; this.write(addr, result); this.setZN(result); this.cycles += 6; break;
            case 0x2E: addr = this.addrAbsolute(); val = this.read(addr); result = ((val << 1) | this.C) & 0xFF; this.C = (val >> 7) & 1; this.write(addr, result); this.setZN(result); this.cycles += 6; break;
            case 0x3E: addr = this.addrAbsoluteX(false); val = this.read(addr); result = ((val << 1) | this.C) & 0xFF; this.C = (val >> 7) & 1; this.write(addr, result); this.setZN(result); this.cycles += 7; break;

            // ROR - Rotate Right
            case 0x6A: result = ((this.A >> 1) | (this.C << 7)) & 0xFF; this.C = this.A & 1; this.A = result; this.setZN(this.A); this.cycles += 2; break;
            case 0x66: addr = this.addrZeroPage(); val = this.read(addr); result = ((val >> 1) | (this.C << 7)) & 0xFF; this.C = val & 1; this.write(addr, result); this.setZN(result); this.cycles += 5; break;
            case 0x76: addr = this.addrZeroPageX(); val = this.read(addr); result = ((val >> 1) | (this.C << 7)) & 0xFF; this.C = val & 1; this.write(addr, result); this.setZN(result); this.cycles += 6; break;
            case 0x6E: addr = this.addrAbsolute(); val = this.read(addr); result = ((val >> 1) | (this.C << 7)) & 0xFF; this.C = val & 1; this.write(addr, result); this.setZN(result); this.cycles += 6; break;
            case 0x7E: addr = this.addrAbsoluteX(false); val = this.read(addr); result = ((val >> 1) | (this.C << 7)) & 0xFF; this.C = val & 1; this.write(addr, result); this.setZN(result); this.cycles += 7; break;

            // JMP
            case 0x4C: this.PC = this.addrAbsolute(); this.cycles += 3; break;
            case 0x6C: this.PC = this.read16Bug(this.read16(this.PC)); this.cycles += 5; break;

            // JSR
            case 0x20:
                this.push16((this.PC + 1) & 0xFFFF);
                this.PC = this.read16(this.PC);
                this.cycles += 6;
                break;

            // RTS
            case 0x60:
                this.PC = (this.pull16() + 1) & 0xFFFF;
                this.cycles += 6;
                break;

            // RTI
            case 0x40:
                this.setFlags(this.pull());
                this.PC = this.pull16();
                this.cycles += 6;
                break;

            // Branch instructions
            case 0x10: this.branch(!this.N); this.cycles += 2; break; // BPL
            case 0x30: this.branch(this.N); this.cycles += 2; break;  // BMI
            case 0x50: this.branch(!this.V); this.cycles += 2; break; // BVC
            case 0x70: this.branch(this.V); this.cycles += 2; break;  // BVS
            case 0x90: this.branch(!this.C); this.cycles += 2; break; // BCC
            case 0xB0: this.branch(this.C); this.cycles += 2; break;  // BCS
            case 0xD0: this.branch(!this.Z); this.cycles += 2; break; // BNE
            case 0xF0: this.branch(this.Z); this.cycles += 2; break;  // BEQ

            // Flag instructions
            case 0x18: this.C = 0; this.cycles += 2; break; // CLC
            case 0x38: this.C = 1; this.cycles += 2; break; // SEC
            case 0x58: this.I = 0; this.cycles += 2; break; // CLI
            case 0x78: this.I = 1; this.cycles += 2; break; // SEI
            case 0xB8: this.V = 0; this.cycles += 2; break; // CLV
            case 0xD8: this.D = 0; this.cycles += 2; break; // CLD
            case 0xF8: this.D = 1; this.cycles += 2; break; // SED

            // BRK
            case 0x00:
                this.PC = (this.PC + 1) & 0xFFFF;
                this.push16(this.PC);
                this.push(this.getFlags() | 0x10);
                this.I = 1;
                this.PC = this.read16(0xFFFE);
                this.cycles += 7;
                break;

            // NOP
            case 0xEA: this.cycles += 2; break;

            // Unofficial NOPs
            case 0x1A: case 0x3A: case 0x5A: case 0x7A: case 0xDA: case 0xFA:
                this.cycles += 2; break;
            case 0x80: case 0x82: case 0x89: case 0xC2: case 0xE2:
                this.read(this.addrImmediate()); this.cycles += 2; break;
            case 0x04: case 0x44: case 0x64:
                this.read(this.addrZeroPage()); this.cycles += 3; break;
            case 0x14: case 0x34: case 0x54: case 0x74: case 0xD4: case 0xF4:
                this.read(this.addrZeroPageX()); this.cycles += 4; break;
            case 0x0C:
                this.read(this.addrAbsolute()); this.cycles += 4; break;
            case 0x1C: case 0x3C: case 0x5C: case 0x7C: case 0xDC: case 0xFC:
                this.read(this.addrAbsoluteX()); this.cycles += 4; break;

            // Unofficial SBC
            case 0xEB:
                val = this.read(this.addrImmediate());
                this.sbc(val);
                this.cycles += 2;
                break;

            // LAX - LDA + LDX
            case 0xA7: val = this.read(this.addrZeroPage()); this.A = val; this.X = val; this.setZN(val); this.cycles += 3; break;
            case 0xB7: val = this.read(this.addrZeroPageY()); this.A = val; this.X = val; this.setZN(val); this.cycles += 4; break;
            case 0xAF: val = this.read(this.addrAbsolute()); this.A = val; this.X = val; this.setZN(val); this.cycles += 4; break;
            case 0xBF: val = this.read(this.addrAbsoluteY()); this.A = val; this.X = val; this.setZN(val); this.cycles += 4; break;
            case 0xA3: val = this.read(this.addrIndirectX()); this.A = val; this.X = val; this.setZN(val); this.cycles += 6; break;
            case 0xB3: val = this.read(this.addrIndirectY()); this.A = val; this.X = val; this.setZN(val); this.cycles += 5; break;

            // SAX - Store A AND X
            case 0x87: this.write(this.addrZeroPage(), this.A & this.X); this.cycles += 3; break;
            case 0x97: this.write(this.addrZeroPageY(), this.A & this.X); this.cycles += 4; break;
            case 0x8F: this.write(this.addrAbsolute(), this.A & this.X); this.cycles += 4; break;
            case 0x83: this.write(this.addrIndirectX(), this.A & this.X); this.cycles += 6; break;

            // DCP - DEC + CMP
            case 0xC7: addr = this.addrZeroPage(); val = (this.read(addr) - 1) & 0xFF; this.write(addr, val); this.compare(this.A, val); this.cycles += 5; break;
            case 0xD7: addr = this.addrZeroPageX(); val = (this.read(addr) - 1) & 0xFF; this.write(addr, val); this.compare(this.A, val); this.cycles += 6; break;
            case 0xCF: addr = this.addrAbsolute(); val = (this.read(addr) - 1) & 0xFF; this.write(addr, val); this.compare(this.A, val); this.cycles += 6; break;
            case 0xDF: addr = this.addrAbsoluteX(false); val = (this.read(addr) - 1) & 0xFF; this.write(addr, val); this.compare(this.A, val); this.cycles += 7; break;
            case 0xDB: addr = this.addrAbsoluteY(false); val = (this.read(addr) - 1) & 0xFF; this.write(addr, val); this.compare(this.A, val); this.cycles += 7; break;
            case 0xC3: addr = this.addrIndirectX(); val = (this.read(addr) - 1) & 0xFF; this.write(addr, val); this.compare(this.A, val); this.cycles += 8; break;
            case 0xD3: addr = this.addrIndirectY(false); val = (this.read(addr) - 1) & 0xFF; this.write(addr, val); this.compare(this.A, val); this.cycles += 8; break;

            // ISC/ISB - INC + SBC
            case 0xE7: addr = this.addrZeroPage(); val = (this.read(addr) + 1) & 0xFF; this.write(addr, val); this.sbc(val); this.cycles += 5; break;
            case 0xF7: addr = this.addrZeroPageX(); val = (this.read(addr) + 1) & 0xFF; this.write(addr, val); this.sbc(val); this.cycles += 6; break;
            case 0xEF: addr = this.addrAbsolute(); val = (this.read(addr) + 1) & 0xFF; this.write(addr, val); this.sbc(val); this.cycles += 6; break;
            case 0xFF: addr = this.addrAbsoluteX(false); val = (this.read(addr) + 1) & 0xFF; this.write(addr, val); this.sbc(val); this.cycles += 7; break;
            case 0xFB: addr = this.addrAbsoluteY(false); val = (this.read(addr) + 1) & 0xFF; this.write(addr, val); this.sbc(val); this.cycles += 7; break;
            case 0xE3: addr = this.addrIndirectX(); val = (this.read(addr) + 1) & 0xFF; this.write(addr, val); this.sbc(val); this.cycles += 8; break;
            case 0xF3: addr = this.addrIndirectY(false); val = (this.read(addr) + 1) & 0xFF; this.write(addr, val); this.sbc(val); this.cycles += 8; break;

            // SLO - ASL + ORA
            case 0x07: addr = this.addrZeroPage(); val = this.read(addr); this.C = (val >> 7) & 1; val = (val << 1) & 0xFF; this.write(addr, val); this.A |= val; this.setZN(this.A); this.cycles += 5; break;
            case 0x17: addr = this.addrZeroPageX(); val = this.read(addr); this.C = (val >> 7) & 1; val = (val << 1) & 0xFF; this.write(addr, val); this.A |= val; this.setZN(this.A); this.cycles += 6; break;
            case 0x0F: addr = this.addrAbsolute(); val = this.read(addr); this.C = (val >> 7) & 1; val = (val << 1) & 0xFF; this.write(addr, val); this.A |= val; this.setZN(this.A); this.cycles += 6; break;
            case 0x1F: addr = this.addrAbsoluteX(false); val = this.read(addr); this.C = (val >> 7) & 1; val = (val << 1) & 0xFF; this.write(addr, val); this.A |= val; this.setZN(this.A); this.cycles += 7; break;
            case 0x1B: addr = this.addrAbsoluteY(false); val = this.read(addr); this.C = (val >> 7) & 1; val = (val << 1) & 0xFF; this.write(addr, val); this.A |= val; this.setZN(this.A); this.cycles += 7; break;
            case 0x03: addr = this.addrIndirectX(); val = this.read(addr); this.C = (val >> 7) & 1; val = (val << 1) & 0xFF; this.write(addr, val); this.A |= val; this.setZN(this.A); this.cycles += 8; break;
            case 0x13: addr = this.addrIndirectY(false); val = this.read(addr); this.C = (val >> 7) & 1; val = (val << 1) & 0xFF; this.write(addr, val); this.A |= val; this.setZN(this.A); this.cycles += 8; break;

            // RLA - ROL + AND
            case 0x27: addr = this.addrZeroPage(); val = this.read(addr); result = ((val << 1) | this.C) & 0xFF; this.C = (val >> 7) & 1; this.write(addr, result); this.A &= result; this.setZN(this.A); this.cycles += 5; break;
            case 0x37: addr = this.addrZeroPageX(); val = this.read(addr); result = ((val << 1) | this.C) & 0xFF; this.C = (val >> 7) & 1; this.write(addr, result); this.A &= result; this.setZN(this.A); this.cycles += 6; break;
            case 0x2F: addr = this.addrAbsolute(); val = this.read(addr); result = ((val << 1) | this.C) & 0xFF; this.C = (val >> 7) & 1; this.write(addr, result); this.A &= result; this.setZN(this.A); this.cycles += 6; break;
            case 0x3F: addr = this.addrAbsoluteX(false); val = this.read(addr); result = ((val << 1) | this.C) & 0xFF; this.C = (val >> 7) & 1; this.write(addr, result); this.A &= result; this.setZN(this.A); this.cycles += 7; break;
            case 0x3B: addr = this.addrAbsoluteY(false); val = this.read(addr); result = ((val << 1) | this.C) & 0xFF; this.C = (val >> 7) & 1; this.write(addr, result); this.A &= result; this.setZN(this.A); this.cycles += 7; break;
            case 0x23: addr = this.addrIndirectX(); val = this.read(addr); result = ((val << 1) | this.C) & 0xFF; this.C = (val >> 7) & 1; this.write(addr, result); this.A &= result; this.setZN(this.A); this.cycles += 8; break;
            case 0x33: addr = this.addrIndirectY(false); val = this.read(addr); result = ((val << 1) | this.C) & 0xFF; this.C = (val >> 7) & 1; this.write(addr, result); this.A &= result; this.setZN(this.A); this.cycles += 8; break;

            // SRE - LSR + EOR
            case 0x47: addr = this.addrZeroPage(); val = this.read(addr); this.C = val & 1; val = (val >> 1) & 0xFF; this.write(addr, val); this.A ^= val; this.setZN(this.A); this.cycles += 5; break;
            case 0x57: addr = this.addrZeroPageX(); val = this.read(addr); this.C = val & 1; val = (val >> 1) & 0xFF; this.write(addr, val); this.A ^= val; this.setZN(this.A); this.cycles += 6; break;
            case 0x4F: addr = this.addrAbsolute(); val = this.read(addr); this.C = val & 1; val = (val >> 1) & 0xFF; this.write(addr, val); this.A ^= val; this.setZN(this.A); this.cycles += 6; break;
            case 0x5F: addr = this.addrAbsoluteX(false); val = this.read(addr); this.C = val & 1; val = (val >> 1) & 0xFF; this.write(addr, val); this.A ^= val; this.setZN(this.A); this.cycles += 7; break;
            case 0x5B: addr = this.addrAbsoluteY(false); val = this.read(addr); this.C = val & 1; val = (val >> 1) & 0xFF; this.write(addr, val); this.A ^= val; this.setZN(this.A); this.cycles += 7; break;
            case 0x43: addr = this.addrIndirectX(); val = this.read(addr); this.C = val & 1; val = (val >> 1) & 0xFF; this.write(addr, val); this.A ^= val; this.setZN(this.A); this.cycles += 8; break;
            case 0x53: addr = this.addrIndirectY(false); val = this.read(addr); this.C = val & 1; val = (val >> 1) & 0xFF; this.write(addr, val); this.A ^= val; this.setZN(this.A); this.cycles += 8; break;

            // RRA - ROR + ADC
            case 0x67: addr = this.addrZeroPage(); val = this.read(addr); result = ((val >> 1) | (this.C << 7)) & 0xFF; this.C = val & 1; this.write(addr, result); this.adc(result); this.cycles += 5; break;
            case 0x77: addr = this.addrZeroPageX(); val = this.read(addr); result = ((val >> 1) | (this.C << 7)) & 0xFF; this.C = val & 1; this.write(addr, result); this.adc(result); this.cycles += 6; break;
            case 0x6F: addr = this.addrAbsolute(); val = this.read(addr); result = ((val >> 1) | (this.C << 7)) & 0xFF; this.C = val & 1; this.write(addr, result); this.adc(result); this.cycles += 6; break;
            case 0x7F: addr = this.addrAbsoluteX(false); val = this.read(addr); result = ((val >> 1) | (this.C << 7)) & 0xFF; this.C = val & 1; this.write(addr, result); this.adc(result); this.cycles += 7; break;
            case 0x7B: addr = this.addrAbsoluteY(false); val = this.read(addr); result = ((val >> 1) | (this.C << 7)) & 0xFF; this.C = val & 1; this.write(addr, result); this.adc(result); this.cycles += 7; break;
            case 0x63: addr = this.addrIndirectX(); val = this.read(addr); result = ((val >> 1) | (this.C << 7)) & 0xFF; this.C = val & 1; this.write(addr, result); this.adc(result); this.cycles += 8; break;
            case 0x73: addr = this.addrIndirectY(false); val = this.read(addr); result = ((val >> 1) | (this.C << 7)) & 0xFF; this.C = val & 1; this.write(addr, result); this.adc(result); this.cycles += 8; break;

            // ANC
            case 0x0B: case 0x2B:
                this.A &= this.read(this.addrImmediate());
                this.setZN(this.A);
                this.C = (this.A >> 7) & 1;
                this.cycles += 2;
                break;

            // ALR
            case 0x4B:
                this.A &= this.read(this.addrImmediate());
                this.C = this.A & 1;
                this.A = (this.A >> 1) & 0xFF;
                this.setZN(this.A);
                this.cycles += 2;
                break;

            // ARR
            case 0x6B:
                this.A &= this.read(this.addrImmediate());
                this.A = ((this.A >> 1) | (this.C << 7)) & 0xFF;
                this.setZN(this.A);
                this.C = (this.A >> 6) & 1;
                this.V = ((this.A >> 6) ^ (this.A >> 5)) & 1;
                this.cycles += 2;
                break;

            // AXS
            case 0xCB:
                val = this.read(this.addrImmediate());
                this.X = ((this.A & this.X) - val) & 0xFF;
                this.C = (this.A & this.X) >= val ? 1 : 0;
                this.setZN(this.X);
                this.cycles += 2;
                break;

            // LAX #imm (ATX/LXA; unstable magic constant, $FF assumed)
            case 0xAB:
                val = this.read(this.addrImmediate());
                this.A = val; this.X = val; this.setZN(val);
                this.cycles += 2;
                break;

            // XAA/ANE #imm (unstable; magic constant $EE)
            case 0x8B:
                val = this.read(this.addrImmediate());
                this.A = (this.A | 0xEE) & this.X & val;
                this.setZN(this.A);
                this.cycles += 2;
                break;

            // LAS abs,Y
            case 0xBB:
                val = this.read(this.addrAbsoluteY()) & this.SP;
                this.A = val; this.X = val; this.SP = val; this.setZN(val);
                this.cycles += 4;
                break;

            // SHY abs,X / SHX abs,Y / AHX (SHA) abs,Y and (ind),Y / TAS (SHS) abs,Y:
            // store reg & (high byte of base address + 1); on a page cross the
            // high byte of the target address is replaced by the stored value
            case 0x9C: this.storeHigh(this.read16(this.PC), this.X, this.Y); this.PC = (this.PC + 2) & 0xFFFF; this.cycles += 5; break;
            case 0x9E: this.storeHigh(this.read16(this.PC), this.Y, this.X); this.PC = (this.PC + 2) & 0xFFFF; this.cycles += 5; break;
            case 0x9F: this.storeHigh(this.read16(this.PC), this.Y, this.A & this.X); this.PC = (this.PC + 2) & 0xFFFF; this.cycles += 5; break;
            case 0x9B:
                this.SP = this.A & this.X;
                this.storeHigh(this.read16(this.PC), this.Y, this.SP);
                this.PC = (this.PC + 2) & 0xFFFF;
                this.cycles += 5;
                break;
            case 0x93: {
                const zp = this.read(this.PC);
                this.PC = (this.PC + 1) & 0xFFFF;
                const base = this.read(zp) | (this.read((zp + 1) & 0xFF) << 8);
                this.storeHigh(base, this.Y, this.A & this.X);
                this.cycles += 6;
                break;
            }

            // KIL/JAM: the CPU locks up until reset
            case 0x02: case 0x12: case 0x22: case 0x32: case 0x42: case 0x52:
            case 0x62: case 0x72: case 0x92: case 0xB2: case 0xD2: case 0xF2:
                this.PC = (this.PC - 1) & 0xFFFF;
                this.jammed = true;
                if (!this.jamWarned) {
                    this.jamWarned = true;
                    console.warn(`CPU jammed: opcode ${op.toString(16)} at ${this.PC.toString(16)}`);
                }
                this.cycles += 2;
                break;

            default:
                // Unreachable: every opcode is handled above
                this.cycles += 2;
                break;
        }
    }

    // Helper for SHX/SHY/SHA/TAS: base address + index, value & (H + 1)
    storeHigh(base, index, reg) {
        let addr = (base + index) & 0xFFFF;
        const val = reg & (((base >> 8) + 1) & 0xFF);
        if ((base & 0xFF00) !== (addr & 0xFF00)) addr = (addr & 0xFF) | (val << 8);
        this.write(addr, val);
    }

    adc(val) {
        const sum = this.A + val + this.C;
        this.C = sum > 0xFF ? 1 : 0;
        this.V = ((~(this.A ^ val) & (this.A ^ sum)) & 0x80) ? 1 : 0;
        this.A = sum & 0xFF;
        this.setZN(this.A);
    }

    sbc(val) {
        this.adc(val ^ 0xFF);
    }
}
