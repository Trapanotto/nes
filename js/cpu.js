// ============================================================================
// CPU - 6502 Processor (Ricoh 2A03 without decimal mode)
// ============================================================================
// Cycle-accurate at the bus level: every CPU cycle is one call of read() or
// write() (dummy reads and dummy writes included), and each access advances
// `cycles` by one. `cycles` is an absolute count since power-on; during an
// access it holds the index of the access cycle itself, so NES.syncPPU() /
// NES.syncAPU() can run the PPU / APU exactly up to that cycle. RAM and ROM
// accesses take a fast path; only I/O accesses go through the NES bus.
//
// Interrupts are polled at the end of the second-to-last cycle of each
// instruction (for taken branches without page crossing: before the operand
// fetch only). At that point the PPU (if an event is due) and the APU are
// caught up, and the decision is stored in `intPending`; the next step()
// then runs the 7-cycle interrupt sequence instead of an instruction.
//
// IRQ sources for CPU.setIRQ(mask, asserted)
const IRQ_FRAME = 1;   // APU frame counter
const IRQ_DMC = 2;     // APU DMC channel
const IRQ_MAPPER = 4;  // cartridge (e.g. MMC3 scanline counter)

class CPU {
    constructor(nes) {
        this.nes = nes;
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
        this.cycles = 0;        // absolute CPU cycle count (index of the current bus cycle)
        this.stallCycles = 0;   // legacy DMC DMA stall (cycles without bus access, applied before the next step)
        this.irqPending = false;
        this.irqLine = 0;
        this.nmiPending = false;   // NMI edge latched (set by the PPU)
        this.irqInhibit = 1;       // I flag as seen by the interrupt poll (CLI/SEI/PLP act one instruction late)
        this.intPending = 0;       // poll result: 0 none, 1 IRQ, 2 NMI -> next step() runs the sequence
        this.pollEarly = 0;        // set by a taken branch without page crossing
        this.oamDmaPage = -1;      // pending OAM DMA ($4014 write), page number
        this.bus = 0;              // last value on the CPU data bus (open bus)
        this.jammed = false;       // KIL/JAM opcode executed
        this.jamWarned = false;
        this.romSideEffects = false;   // mapper reads of $8000-$FFFF have side effects: no dummy-read shortcut
        // DMC DMA request (see NES.scheduleDmcDma): absolute cycle from which
        // the DMC wants the bus, and the address to fetch.
        this.dmcDmaAt = Infinity;
        this.dmcDmaAddr = 0;
        this.lastPoll = 0;         // cycle of the last instruction's interrupt poll (NES.stepFrame)
        // Internal RAM (shared with the NES object, which sets it)
        this.ram = (nes && nes.ram) ? nes.ram : new Uint8Array(2048);
    }

    // Power-on state, followed by the reset sequence.
    powerOn() {
        this.A = 0; this.X = 0; this.Y = 0;
        this.SP = 0;
        this.C = 0; this.Z = 0; this.I = 1; this.D = 0; this.B = 0; this.V = 0; this.N = 0;
        this.PC = 0;
        this.cycles = 0;
        this.bus = 0;
        this.resetSequence();
    }

    // Reset button: only I is set and S decremented by 3 (the reset sequence
    // is an interrupt sequence whose stack writes are turned into reads).
    reset() {
        this.resetSequence();
    }

    resetSequence() {
        this.stallCycles = 0;
        this.irqPending = false;
        this.irqLine = 0;
        this.nmiPending = false;
        this.intPending = 0;
        this.pollEarly = 0;
        this.oamDmaPage = -1;
        this.dmcDmaAt = Infinity;
        this.jammed = false;
        this.lastPoll = 0;
        // 2 dummy reads of PC, 3 suppressed pushes (reads of the stack)
        this.cycles += 5;
        this.SP = (this.SP - 3) & 0xFF;
        this.I = 1;
        this.irqInhibit = 1;
        if (this.nes && this.nes.mapper && this.nes.mapper.prgRom) {
            const lo = this.read(0xFFFC);
            this.PC = lo | (this.read(0xFFFD) << 8);
        } else {
            this.cycles += 2;
        }
    }

    // ---------------------------------------------------------------- bus
    read(addr) {
        let v;
        if (addr < 0x2000) v = this.ram[addr & 0x7FF];
        else if (addr >= 0x8000) v = this.nes.mapper.cpuRead(addr);
        else v = this.nes.cpuRead(addr);
        if (this.cycles >= this.dmcDmaAt) return this.dmcHalt(addr, v);
        this.cycles++;
        this.bus = v;
        return v;
    }

    write(addr, val) {
        this.bus = val;
        if (addr < 0x2000) this.ram[addr & 0x7FF] = val;
        else this.nes.cpuWrite(addr, val);
        this.cycles++;
    }

    // Dummy read without using the value (skips the call for RAM/ROM, which
    // have no read side effects).
    dummy(addr) {
        if (addr < 0x2000 || (addr >= 0x8000 && !this.romSideEffects)) {
            if (this.cycles >= this.dmcDmaAt) { this.read(addr); return; }
            this.cycles++;
        } else {
            this.read(addr);
        }
    }

    read16(addr) {
        return this.read(addr) | (this.read((addr + 1) & 0xFFFF) << 8);
    }

    fetch() {
        const pc = this.PC;
        this.PC = (pc + 1) & 0xFFFF;
        return this.read(pc);
    }

    push(val) {
        this.write(0x100 | this.SP, val);
        this.SP = (this.SP - 1) & 0xFF;
    }

    pull() {
        this.SP = (this.SP + 1) & 0xFF;
        return this.read(0x100 | this.SP);
    }

    // ---------------------------------------------------------------- DMA
    // DMA "get" (read) cycles are the odd CPU cycles, "put" cycles the even
    // ones (calibrated with cpu_interrupts_v2/4-irq_and_dma; the APU cycle
    // parity is the same: apuCycle and cpu.cycles both start at 0 at power-on).
    //
    // DMC DMA: the CPU is halted on a read cycle at or after dmcDmaAt. The
    // halted read is repeated on the halt and dummy cycles (and an alignment
    // cycle if the DMA read would fall on a put cycle); then the DMC byte is
    // read and the CPU's read is repeated for real.
    // `v` is the value of the read already performed on the halt cycle.
    // The joypad ports see the repeated reads as one continuous read (/OE stays low), so only the halt
    // cycle and the final read clock the shift register there (dmc_dma_during_read4/dma_4016_read).
    dmcHalt(addr, v) {
        this.dmcDmaAt = Infinity;
        this.cycles++;                                   // halt cycle (read performed above)
        this.bus = v;
        if ((addr & 0xFFFE) === 0x4016) {
            this.cycles++;                               // dummy cycle
            if ((this.cycles & 1) === 0) this.cycles++;  // alignment
        } else {
            this.read(addr);                             // dummy cycle
            if ((this.cycles & 1) === 0) this.read(addr);    // alignment: DMA read on a get cycle
        }
        this.dmcDmaRead();
        return this.read(addr);
    }

    // The DMA read cycle itself.
    dmcDmaRead() {
        const nes = this.nes;
        const a = this.dmcDmaAddr;
        let v;
        if (a >= 0x8000) v = nes.mapper.cpuRead(a);
        else if (a < 0x2000) v = this.ram[a & 0x7FF];
        else v = nes.cpuRead(a);
        const at = this.cycles;
        this.cycles++;
        this.bus = v;
        nes.dmcDmaDone(v, at);
    }

    // Plain bus read cycle (no DMC halt check), used by the OAM DMA
    busRead(addr) {
        let v;
        if (addr < 0x2000) v = this.ram[addr & 0x7FF];
        else if (addr >= 0x8000) v = this.nes.mapper.cpuRead(addr);
        else v = this.nes.cpuRead(addr);
        this.cycles++;
        this.bus = v;
        return v;
    }

    // Halt / alignment cycle of the OAM DMA: repeats the read of PC (no DMC check, the loop handles it)
    oamIdle() {
        const pc = this.PC;
        if (pc < 0x2000 || (pc >= 0x8000 && !this.romSideEffects)) this.cycles++;
        else this.busRead(pc);
    }

    // OAM DMA: halt cycle, optional alignment cycle, 256 get/put pairs.
    // Every put cycle is an ordinary $2004 write. While rendering is enabled
    // on a visible or the pre-render line such a write stores nothing and only
    // bumps OAMADDR by 4 (PPU.writeRegister), so if any put cycle can fall on
    // a rendering line, each write runs the PPU to its own cycle and goes
    // through writeRegister. Otherwise (rendering off, or the whole DMA inside
    // lines 240 .. pre-render - 1: the usual DMA in vblank) the bytes go
    // straight into OAM.
    oamDma() {
        const page = this.oamDmaPage << 8;
        this.oamDmaPage = -1;
        const nes = this.nes, ppu = nes.ppu;
        // A DMC DMA due by now shares the halt cycle (its halt cannot be earlier than this cycle)
        if (this.dmcDmaAt < this.cycles) this.dmcDmaAt = this.cycles;
        this.oamIdle();                                     // halt cycle
        if ((this.cycles & 1) === 0) this.oamIdle();        // alignment
        let synced = false;
        if ((ppu.mask & 0x18) !== 0) {
            // Rendering on (PPUMASK cannot change while the CPU is halted):
            // direct path only if the last put cycle (512 cycles plus up to
            // two DMC fetches of 4 cycles) still lies before the pre-render line.
            nes.syncPPUWrite();
            const sl = ppu.scanline;
            const left = (ppu.preLine - sl) * 341 - ppu.cycle;     // dots until the pre-render line
            synced = sl < 240 || sl >= ppu.preLine || nes.dotForWrite(this.cycles + 524) - ppu.dotClock >= left;
        }
        for (let i = 0; i < 256; i++) {
            // A DMC DMA takes a get cycle once its halt and dummy cycles (overlapping OAM DMA cycles)
            // have passed; one more cycle realigns the OAM DMA.
            if (this.cycles >= this.dmcDmaAt + 2) { this.dmcDmaAt = Infinity; this.dmcDmaRead(); this.cycles++; }
            const v = this.busRead(page | i);
            if (synced) {
                nes.syncPPUWrite();                 // PPU at the put cycle (this.cycles)
                ppu.writeRegister(0x2004, v);
            } else {
                ppu.oam[ppu.oamAddr] = v;
                ppu.oamAddr = (ppu.oamAddr + 1) & 0xFF;
                ppu.openBusWrite(v);
            }
            this.cycles++;
        }
        if (synced) nes.updateEventCycle();
        // A DMC DMA that was already halting the CPU during the OAM DMA finishes now
        // (its remaining halt/dummy cycles, alignment, read).
        if (this.cycles >= this.dmcDmaAt) {
            const ready = this.dmcDmaAt + 2;
            this.dmcDmaAt = Infinity;
            while (this.cycles < ready || (this.cycles & 1) === 0) this.cycles++;
            this.dmcDmaRead();
        }
    }


    // ---------------------------------------------------------------- flags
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

    triggerNMI() {
        this.nmiPending = true;
    }

    // Level-triggered IRQ line shared by several sources (see IRQ_* masks).
    // A source asserts its bit and must clear it again when acknowledged.
    setIRQ(mask, asserted) {
        if (asserted) this.irqLine |= mask;
        else this.irqLine &= ~mask;
    }

    // Legacy IRQ request (kept for old callers). The request stays pending
    // while I is set and is cleared when the IRQ is taken.
    triggerIRQ() {
        this.irqPending = true;
    }

    // 7-cycle IRQ / NMI sequence (BRK shares the tail). An NMI that is
    // latched before the vector fetch hijacks an IRQ/BRK sequence.
    interrupt(nmi) {
        this.dummy(this.PC);
        this.dummy(this.PC);
        this.push(this.PC >> 8);
        this.push(this.PC & 0xFF);
        this.vectorTail(nmi ? 1 : 0, 0x20);
        this.irqPending = false;
    }

    // Push P, then fetch the vector (NMI if one is latched by now).
    vectorTail(nmi, pFlags) {
        this.nes.syncEvents(this.cycles);
        if (this.nmiPending) nmi = 1;
        this.push((this.getFlags() & ~0x30) | pFlags);
        this.I = 1;
        let vec = 0xFFFE;
        if (nmi) { vec = 0xFFFA; this.nmiPending = false; }
        const lo = this.read(vec);
        this.PC = lo | (this.read(vec + 1) << 8);
        this.irqInhibit = 1;
    }

    saveState() {
        return {
            A: this.A, X: this.X, Y: this.Y, SP: this.SP, PC: this.PC,
            C: this.C, Z: this.Z, I: this.I, D: this.D, B: this.B, V: this.V, N: this.N,
            cycles: this.cycles, stallCycles: this.stallCycles,
            irqPending: this.irqPending, irqLine: this.irqLine, nmiPending: this.nmiPending,
            irqInhibit: this.irqInhibit, jammed: this.jammed,
            intPending: this.intPending, oamDmaPage: this.oamDmaPage, bus: this.bus,
            dmcDmaAt: this.dmcDmaAt === Infinity ? -1 : this.dmcDmaAt, dmcDmaAddr: this.dmcDmaAddr
        };
    }

    loadState(state) {
        this.A = state.A; this.X = state.X; this.Y = state.Y; this.SP = state.SP; this.PC = state.PC;
        this.C = state.C; this.Z = state.Z; this.I = state.I; this.D = state.D; this.B = state.B; this.V = state.V; this.N = state.N;
        this.cycles = state.cycles; this.stallCycles = state.stallCycles | 0;
        this.irqPending = !!state.irqPending; this.irqLine = state.irqLine || 0; this.nmiPending = !!state.nmiPending;
        this.irqInhibit = state.irqInhibit !== undefined ? state.irqInhibit : this.I;
        this.jammed = !!state.jammed;
        this.intPending = state.intPending | 0;
        this.oamDmaPage = state.oamDmaPage !== undefined ? state.oamDmaPage : -1;
        this.bus = state.bus | 0;
        this.dmcDmaAt = (state.dmcDmaAt === undefined || state.dmcDmaAt < 0) ? Infinity : state.dmcDmaAt;
        this.dmcDmaAddr = state.dmcDmaAddr | 0;
        this.pollEarly = 0;
        this.lastPoll = 0;
    }

    // Executes one instruction, or the interrupt sequence if the previous
    // poll requested one (a pending OAM DMA / legacy stall comes first).
    // Returns the CPU cycles used.
    step() {
        const start = this.cycles;
        if (this.stallCycles > 0) {
            this.cycles += this.stallCycles;
            this.stallCycles = 0;
        }
        if (this.oamDmaPage >= 0) this.oamDma();

        if (this.intPending !== 0) {
            const nmi = this.intPending === 2;
            this.intPending = 0;
            this.interrupt(nmi);
            return this.cycles - start;
        }

        if (this.jammed) {
            // A jammed CPU ignores interrupts; time still passes
            this.cycles += 2;
            const nes = this.nes;
            if (this.cycles >= nes.eventCycle) nes.syncPPUTo(this.cycles);
            if (nes.apuCycle < this.cycles) nes.syncAPU(this.cycles);
            return this.cycles - start;
        }

        const opcode = this.fetch();
        let inhibit = this.I;
        this.execute(opcode);
        // CLI, SEI and PLP change I after the poll of their last cycle
        if (opcode !== 0x58 && opcode !== 0x78 && opcode !== 0x28) inhibit = this.I;
        this.irqInhibit = inhibit;

        // Interrupt poll at the end of the second-to-last cycle
        const poll = this.cycles - 1 - this.pollEarly;
        this.pollEarly = 0;
        const nes = this.nes;
        if (poll >= nes.eventCycle) nes.syncPPUTo(poll);
        // The APU is caught up once it may have raised an IRQ (nes.apuEventCycle;
        // undefined before the first updateEventCycle: always)
        if (!(poll < nes.apuEventCycle)) nes.syncAPU(poll);
        this.lastPoll = poll;
        if (opcode === 0x00) return this.cycles - start;   // BRK (like IRQ/NMI) does not poll
        if (this.nmiPending) this.intPending = 2;
        else if ((this.irqLine !== 0 || this.irqPending) && !inhibit) this.intPending = 1;
        return this.cycles - start;
    }

    // ---------------------------------------------------------------- addressing
    // Each helper performs the cycles of its addressing mode up to (not
    // including) the data access and returns the effective address.
    zpx() { const b = this.fetch(); this.dummy(b); return (b + this.X) & 0xFF; }
    zpy() { const b = this.fetch(); this.dummy(b); return (b + this.Y) & 0xFF; }
    abs() { const lo = this.fetch(); return lo | (this.fetch() << 8); }
    // Indexed, read access: dummy read of the un-fixed address on page cross
    absR(idx) {
        const lo = this.fetch(), hi = this.fetch() << 8;
        const s = lo + idx;
        if (s > 0xFF) this.dummy(hi | (s & 0xFF));
        return (hi + s) & 0xFFFF;
    }
    // Indexed, write / read-modify-write: the dummy read always happens
    absW(idx) {
        const lo = this.fetch(), hi = this.fetch() << 8;
        const s = lo + idx;
        this.dummy(hi | (s & 0xFF));
        return (hi + s) & 0xFFFF;
    }
    izx() {
        const b = this.fetch();
        this.dummy(b);
        const p = (b + this.X) & 0xFF;
        const lo = this.read(p);
        return lo | (this.read((p + 1) & 0xFF) << 8);
    }
    izyR() {
        const p = this.fetch();
        const lo = this.read(p), hi = this.read((p + 1) & 0xFF) << 8;
        const s = lo + this.Y;
        if (s > 0xFF) this.dummy(hi | (s & 0xFF));
        return (hi + s) & 0xFFFF;
    }
    izyW() {
        const p = this.fetch();
        const lo = this.read(p), hi = this.read((p + 1) & 0xFF) << 8;
        const s = lo + this.Y;
        this.dummy(hi | (s & 0xFF));
        return (hi + s) & 0xFFFF;
    }
    // Implied / accumulator: dummy read of the next byte
    impl() { this.dummy(this.PC); }

    branch(cond) {
        const off = this.fetch();
        if (!cond) return;
        const old = this.PC;
        const pc = (old + (off < 128 ? off : off - 256)) & 0xFFFF;
        this.dummy(old);
        if ((old ^ pc) & 0xFF00) this.dummy((old & 0xFF00) | (pc & 0xFF));
        else this.pollEarly = 1;
        this.PC = pc;
    }

    // ---------------------------------------------------------------- ALU
    ora(v) { this.A |= v; this.setZN(this.A); }
    and(v) { this.A &= v; this.setZN(this.A); }
    eor(v) { this.A ^= v; this.setZN(this.A); }
    lda(v) { this.A = v; this.setZN(v); }
    ldx(v) { this.X = v; this.setZN(v); }
    ldy(v) { this.Y = v; this.setZN(v); }
    lax(v) { this.A = v; this.X = v; this.setZN(v); }
    bit(v) {
        this.Z = (this.A & v) === 0 ? 1 : 0;
        this.V = (v >> 6) & 1;
        this.N = v >> 7;
    }
    compare(a, b) {
        this.C = (a >= b) ? 1 : 0;
        this.setZN((a - b) & 0xFF);
    }
    adc(val) {
        const sum = this.A + val + this.C;
        this.C = sum > 0xFF ? 1 : 0;
        this.V = ((~(this.A ^ val) & (this.A ^ sum)) & 0x80) ? 1 : 0;
        this.A = sum & 0xFF;
        this.setZN(this.A);
    }
    sbc(val) { this.adc(val ^ 0xFF); }

    // Shift/rotate values (set C, return result)
    asl(v) { this.C = v >> 7; return (v << 1) & 0xFF; }
    lsr(v) { this.C = v & 1; return v >> 1; }
    rol(v) { const r = ((v << 1) | this.C) & 0xFF; this.C = v >> 7; return r; }
    ror(v) { const r = (v >> 1) | (this.C << 7); this.C = v & 1; return r; }

    // Read-modify-write on memory: read, write the old value back, write the
    // new one. `op`: 0 ASL 1 ROL 2 LSR 3 ROR 4 DEC 5 INC; unofficial combos
    // 6 SLO 7 RLA 8 SRE 9 RRA 10 DCP 11 ISC.
    rmw(addr, op) {
        let v = this.read(addr);
        this.write(addr, v);
        switch (op) {
            case 0: v = this.asl(v); this.setZN(v); break;
            case 1: v = this.rol(v); this.setZN(v); break;
            case 2: v = this.lsr(v); this.setZN(v); break;
            case 3: v = this.ror(v); this.setZN(v); break;
            case 4: v = (v - 1) & 0xFF; this.setZN(v); break;
            case 5: v = (v + 1) & 0xFF; this.setZN(v); break;
            case 6: v = this.asl(v); this.ora(v); break;
            case 7: v = this.rol(v); this.and(v); break;
            case 8: v = this.lsr(v); this.eor(v); break;
            case 9: v = this.ror(v); this.adc(v); break;
            case 10: v = (v - 1) & 0xFF; this.compare(this.A, v); break;
            default: v = (v + 1) & 0xFF; this.sbc(v); break;
        }
        this.write(addr, v);
    }

    // SHY abs,X / SHX abs,Y / SHA abs,Y and (ind),Y / TAS abs,Y:
    // store reg & (high byte of base address + 1); on a page cross the high
    // byte of the target address is replaced by the stored value.
    storeHigh(base, index, reg) {
        const s = (base & 0xFF) + index;
        this.dummy((base & 0xFF00) | (s & 0xFF));
        let addr = (base + index) & 0xFFFF;
        const val = reg & (((base >> 8) + 1) & 0xFF);
        if (s > 0xFF) addr = (addr & 0xFF) | (val << 8);
        this.write(addr, val);
    }

    // ---------------------------------------------------------------- opcodes
    execute(op) {
        let addr, v;
        switch (op) {
            // ---- loads
            case 0xA9: this.lda(this.fetch()); break;
            case 0xA5: this.lda(this.read(this.fetch())); break;
            case 0xB5: this.lda(this.read(this.zpx())); break;
            case 0xAD: this.lda(this.read(this.abs())); break;
            case 0xBD: this.lda(this.read(this.absR(this.X))); break;
            case 0xB9: this.lda(this.read(this.absR(this.Y))); break;
            case 0xA1: this.lda(this.read(this.izx())); break;
            case 0xB1: this.lda(this.read(this.izyR())); break;

            case 0xA2: this.ldx(this.fetch()); break;
            case 0xA6: this.ldx(this.read(this.fetch())); break;
            case 0xB6: this.ldx(this.read(this.zpy())); break;
            case 0xAE: this.ldx(this.read(this.abs())); break;
            case 0xBE: this.ldx(this.read(this.absR(this.Y))); break;

            case 0xA0: this.ldy(this.fetch()); break;
            case 0xA4: this.ldy(this.read(this.fetch())); break;
            case 0xB4: this.ldy(this.read(this.zpx())); break;
            case 0xAC: this.ldy(this.read(this.abs())); break;
            case 0xBC: this.ldy(this.read(this.absR(this.X))); break;

            // ---- stores
            case 0x85: this.write(this.fetch(), this.A); break;
            case 0x95: this.write(this.zpx(), this.A); break;
            case 0x8D: this.write(this.abs(), this.A); break;
            case 0x9D: this.write(this.absW(this.X), this.A); break;
            case 0x99: this.write(this.absW(this.Y), this.A); break;
            case 0x81: this.write(this.izx(), this.A); break;
            case 0x91: this.write(this.izyW(), this.A); break;

            case 0x86: this.write(this.fetch(), this.X); break;
            case 0x96: this.write(this.zpy(), this.X); break;
            case 0x8E: this.write(this.abs(), this.X); break;

            case 0x84: this.write(this.fetch(), this.Y); break;
            case 0x94: this.write(this.zpx(), this.Y); break;
            case 0x8C: this.write(this.abs(), this.Y); break;

            // ---- transfers
            case 0xAA: this.impl(); this.X = this.A; this.setZN(this.X); break; // TAX
            case 0xA8: this.impl(); this.Y = this.A; this.setZN(this.Y); break; // TAY
            case 0xBA: this.impl(); this.X = this.SP; this.setZN(this.X); break; // TSX
            case 0x8A: this.impl(); this.A = this.X; this.setZN(this.A); break; // TXA
            case 0x9A: this.impl(); this.SP = this.X; break; // TXS
            case 0x98: this.impl(); this.A = this.Y; this.setZN(this.A); break; // TYA

            // ---- stack
            case 0x48: this.impl(); this.push(this.A); break; // PHA
            case 0x08: this.impl(); this.push(this.getFlags() | 0x10); break; // PHP
            case 0x68: this.impl(); this.dummy(0x100 | this.SP); this.lda(this.pull()); break; // PLA
            case 0x28: this.impl(); this.dummy(0x100 | this.SP); this.setFlags(this.pull()); break; // PLP

            // ---- ALU
            case 0x69: this.adc(this.fetch()); break;
            case 0x65: this.adc(this.read(this.fetch())); break;
            case 0x75: this.adc(this.read(this.zpx())); break;
            case 0x6D: this.adc(this.read(this.abs())); break;
            case 0x7D: this.adc(this.read(this.absR(this.X))); break;
            case 0x79: this.adc(this.read(this.absR(this.Y))); break;
            case 0x61: this.adc(this.read(this.izx())); break;
            case 0x71: this.adc(this.read(this.izyR())); break;

            case 0xE9: case 0xEB: this.sbc(this.fetch()); break;
            case 0xE5: this.sbc(this.read(this.fetch())); break;
            case 0xF5: this.sbc(this.read(this.zpx())); break;
            case 0xED: this.sbc(this.read(this.abs())); break;
            case 0xFD: this.sbc(this.read(this.absR(this.X))); break;
            case 0xF9: this.sbc(this.read(this.absR(this.Y))); break;
            case 0xE1: this.sbc(this.read(this.izx())); break;
            case 0xF1: this.sbc(this.read(this.izyR())); break;

            case 0x29: this.and(this.fetch()); break;
            case 0x25: this.and(this.read(this.fetch())); break;
            case 0x35: this.and(this.read(this.zpx())); break;
            case 0x2D: this.and(this.read(this.abs())); break;
            case 0x3D: this.and(this.read(this.absR(this.X))); break;
            case 0x39: this.and(this.read(this.absR(this.Y))); break;
            case 0x21: this.and(this.read(this.izx())); break;
            case 0x31: this.and(this.read(this.izyR())); break;

            case 0x49: this.eor(this.fetch()); break;
            case 0x45: this.eor(this.read(this.fetch())); break;
            case 0x55: this.eor(this.read(this.zpx())); break;
            case 0x4D: this.eor(this.read(this.abs())); break;
            case 0x5D: this.eor(this.read(this.absR(this.X))); break;
            case 0x59: this.eor(this.read(this.absR(this.Y))); break;
            case 0x41: this.eor(this.read(this.izx())); break;
            case 0x51: this.eor(this.read(this.izyR())); break;

            case 0x09: this.ora(this.fetch()); break;
            case 0x05: this.ora(this.read(this.fetch())); break;
            case 0x15: this.ora(this.read(this.zpx())); break;
            case 0x0D: this.ora(this.read(this.abs())); break;
            case 0x1D: this.ora(this.read(this.absR(this.X))); break;
            case 0x19: this.ora(this.read(this.absR(this.Y))); break;
            case 0x01: this.ora(this.read(this.izx())); break;
            case 0x11: this.ora(this.read(this.izyR())); break;

            case 0xC9: this.compare(this.A, this.fetch()); break;
            case 0xC5: this.compare(this.A, this.read(this.fetch())); break;
            case 0xD5: this.compare(this.A, this.read(this.zpx())); break;
            case 0xCD: this.compare(this.A, this.read(this.abs())); break;
            case 0xDD: this.compare(this.A, this.read(this.absR(this.X))); break;
            case 0xD9: this.compare(this.A, this.read(this.absR(this.Y))); break;
            case 0xC1: this.compare(this.A, this.read(this.izx())); break;
            case 0xD1: this.compare(this.A, this.read(this.izyR())); break;

            case 0xE0: this.compare(this.X, this.fetch()); break;
            case 0xE4: this.compare(this.X, this.read(this.fetch())); break;
            case 0xEC: this.compare(this.X, this.read(this.abs())); break;
            case 0xC0: this.compare(this.Y, this.fetch()); break;
            case 0xC4: this.compare(this.Y, this.read(this.fetch())); break;
            case 0xCC: this.compare(this.Y, this.read(this.abs())); break;

            case 0x24: this.bit(this.read(this.fetch())); break;
            case 0x2C: this.bit(this.read(this.abs())); break;

            // ---- increments / decrements
            case 0xE8: this.impl(); this.X = (this.X + 1) & 0xFF; this.setZN(this.X); break;
            case 0xC8: this.impl(); this.Y = (this.Y + 1) & 0xFF; this.setZN(this.Y); break;
            case 0xCA: this.impl(); this.X = (this.X - 1) & 0xFF; this.setZN(this.X); break;
            case 0x88: this.impl(); this.Y = (this.Y - 1) & 0xFF; this.setZN(this.Y); break;

            // ---- accumulator shifts
            case 0x0A: this.impl(); this.A = this.asl(this.A); this.setZN(this.A); break;
            case 0x4A: this.impl(); this.A = this.lsr(this.A); this.setZN(this.A); break;
            case 0x2A: this.impl(); this.A = this.rol(this.A); this.setZN(this.A); break;
            case 0x6A: this.impl(); this.A = this.ror(this.A); this.setZN(this.A); break;

            // ---- read-modify-write (official + unofficial), by addressing mode
            case 0x06: case 0x26: case 0x46: case 0x66: case 0xC6: case 0xE6:
            case 0x07: case 0x27: case 0x47: case 0x67: case 0xC7: case 0xE7:
                this.rmw(this.fetch(), RMW_OP[op]); break;
            case 0x16: case 0x36: case 0x56: case 0x76: case 0xD6: case 0xF6:
            case 0x17: case 0x37: case 0x57: case 0x77: case 0xD7: case 0xF7:
                this.rmw(this.zpx(), RMW_OP[op]); break;
            case 0x0E: case 0x2E: case 0x4E: case 0x6E: case 0xCE: case 0xEE:
            case 0x0F: case 0x2F: case 0x4F: case 0x6F: case 0xCF: case 0xEF:
                this.rmw(this.abs(), RMW_OP[op]); break;
            case 0x1E: case 0x3E: case 0x5E: case 0x7E: case 0xDE: case 0xFE:
            case 0x1F: case 0x3F: case 0x5F: case 0x7F: case 0xDF: case 0xFF:
                this.rmw(this.absW(this.X), RMW_OP[op]); break;
            case 0x1B: case 0x3B: case 0x5B: case 0x7B: case 0xDB: case 0xFB:
                this.rmw(this.absW(this.Y), RMW_OP[op]); break;
            case 0x03: case 0x23: case 0x43: case 0x63: case 0xC3: case 0xE3:
                this.rmw(this.izx(), RMW_OP[op]); break;
            case 0x13: case 0x33: case 0x53: case 0x73: case 0xD3: case 0xF3:
                this.rmw(this.izyW(), RMW_OP[op]); break;

            // ---- jumps / subroutines
            case 0x4C: { // JMP abs
                const lo = this.fetch();
                this.PC = lo | (this.read(this.PC) << 8);
                break;
            }
            case 0x6C: { // JMP (ind), page-wrap bug
                const p = this.abs();
                const lo = this.read(p);
                this.PC = lo | (this.read((p & 0xFF00) | ((p + 1) & 0xFF)) << 8);
                break;
            }
            case 0x20: { // JSR
                const lo = this.fetch();
                this.dummy(0x100 | this.SP);
                this.push(this.PC >> 8);
                this.push(this.PC & 0xFF);
                this.PC = lo | (this.read(this.PC) << 8);
                break;
            }
            case 0x60: { // RTS
                this.impl();
                this.dummy(0x100 | this.SP);
                const lo = this.pull();
                this.PC = lo | (this.pull() << 8);
                this.dummy(this.PC);
                this.PC = (this.PC + 1) & 0xFFFF;
                break;
            }
            case 0x40: { // RTI
                this.impl();
                this.dummy(0x100 | this.SP);
                this.setFlags(this.pull());
                const lo = this.pull();
                this.PC = lo | (this.pull() << 8);
                break;
            }
            case 0x00: // BRK
                this.fetch();
                this.push(this.PC >> 8);
                this.push(this.PC & 0xFF);
                this.vectorTail(0, 0x30);
                break;

            // ---- branches
            case 0x10: this.branch(!this.N); break; // BPL
            case 0x30: this.branch(this.N); break;  // BMI
            case 0x50: this.branch(!this.V); break; // BVC
            case 0x70: this.branch(this.V); break;  // BVS
            case 0x90: this.branch(!this.C); break; // BCC
            case 0xB0: this.branch(this.C); break;  // BCS
            case 0xD0: this.branch(!this.Z); break; // BNE
            case 0xF0: this.branch(this.Z); break;  // BEQ

            // ---- flags
            case 0x18: this.impl(); this.C = 0; break; // CLC
            case 0x38: this.impl(); this.C = 1; break; // SEC
            case 0x58: this.impl(); this.I = 0; break; // CLI
            case 0x78: this.impl(); this.I = 1; break; // SEI
            case 0xB8: this.impl(); this.V = 0; break; // CLV
            case 0xD8: this.impl(); this.D = 0; break; // CLD
            case 0xF8: this.impl(); this.D = 1; break; // SED

            // ---- NOPs (official and unofficial)
            case 0xEA: case 0x1A: case 0x3A: case 0x5A: case 0x7A: case 0xDA: case 0xFA:
                this.impl(); break;
            case 0x80: case 0x82: case 0x89: case 0xC2: case 0xE2:
                this.fetch(); break;
            case 0x04: case 0x44: case 0x64:
                this.read(this.fetch()); break;
            case 0x14: case 0x34: case 0x54: case 0x74: case 0xD4: case 0xF4:
                this.read(this.zpx()); break;
            case 0x0C:
                this.read(this.abs()); break;
            case 0x1C: case 0x3C: case 0x5C: case 0x7C: case 0xDC: case 0xFC:
                this.read(this.absR(this.X)); break;

            // ---- unofficial loads / stores
            case 0xA7: this.lax(this.read(this.fetch())); break;
            case 0xB7: this.lax(this.read(this.zpy())); break;
            case 0xAF: this.lax(this.read(this.abs())); break;
            case 0xBF: this.lax(this.read(this.absR(this.Y))); break;
            case 0xA3: this.lax(this.read(this.izx())); break;
            case 0xB3: this.lax(this.read(this.izyR())); break;

            case 0x87: this.write(this.fetch(), this.A & this.X); break;
            case 0x97: this.write(this.zpy(), this.A & this.X); break;
            case 0x8F: this.write(this.abs(), this.A & this.X); break;
            case 0x83: this.write(this.izx(), this.A & this.X); break;

            // ---- unofficial immediate ops
            case 0x0B: case 0x2B: // ANC
                this.and(this.fetch());
                this.C = this.A >> 7;
                break;
            case 0x4B: // ALR
                this.A &= this.fetch();
                this.A = this.lsr(this.A);
                this.setZN(this.A);
                break;
            case 0x6B: // ARR
                this.A &= this.fetch();
                this.A = (this.A >> 1) | (this.C << 7);
                this.setZN(this.A);
                this.C = (this.A >> 6) & 1;
                this.V = ((this.A >> 6) ^ (this.A >> 5)) & 1;
                break;
            case 0xCB: { // AXS: X = (A & X) - imm, carry like CMP
                v = this.fetch();
                const t = this.A & this.X;
                this.C = t >= v ? 1 : 0;
                this.X = (t - v) & 0xFF;
                this.setZN(this.X);
                break;
            }
            case 0xAB: // LAX #imm (ATX/LXA; unstable magic constant, $FF assumed)
                this.lax(this.fetch());
                break;
            case 0x8B: // XAA/ANE #imm (unstable; magic constant $EE)
                v = this.fetch();
                this.A = (this.A | 0xEE) & this.X & v;
                this.setZN(this.A);
                break;
            case 0xBB: // LAS abs,Y
                v = this.read(this.absR(this.Y)) & this.SP;
                this.A = v; this.X = v; this.SP = v; this.setZN(v);
                break;

            // ---- unofficial unstable stores
            case 0x9C: this.storeHigh(this.abs(), this.X, this.Y); break;          // SHY abs,X
            case 0x9E: this.storeHigh(this.abs(), this.Y, this.X); break;          // SHX abs,Y
            case 0x9F: this.storeHigh(this.abs(), this.Y, this.A & this.X); break; // SHA abs,Y
            case 0x9B: // TAS abs,Y
                addr = this.abs();
                this.SP = this.A & this.X;
                this.storeHigh(addr, this.Y, this.SP);
                break;
            case 0x93: { // SHA (ind),Y
                const p = this.fetch();
                const lo = this.read(p);
                const base = lo | (this.read((p + 1) & 0xFF) << 8);
                this.storeHigh(base, this.Y, this.A & this.X);
                break;
            }

            // ---- KIL/JAM: the CPU locks up until reset
            default:
                this.PC = (this.PC - 1) & 0xFFFF;
                this.jammed = true;
                if (!this.jamWarned) {
                    this.jamWarned = true;
                    console.warn(`CPU jammed: opcode ${op.toString(16)} at ${this.PC.toString(16)}`);
                }
                this.cycles++;
                break;
        }
    }
}

// Read-modify-write operation per opcode (see CPU.rmw)
const RMW_OP = new Uint8Array(256);
(function () {
    const groups = [[0x06, 0], [0x26, 1], [0x46, 2], [0x66, 3], [0xC6, 4], [0xE6, 5],
        [0x07, 6], [0x27, 7], [0x47, 8], [0x67, 9], [0xC7, 10], [0xE7, 11]];
    for (const [base, op] of groups) {
        // zp, zp,X, abs, abs,X (+0x00, +0x10, +0x08, +0x18) and for the unofficial
        // ones also (ind,X) -4, (ind),Y +0x0C, abs,Y +0x14
        for (const d of [0x00, 0x10, 0x08, 0x18]) RMW_OP[base + d] = op;
        if (base & 1) { RMW_OP[base - 4] = op; RMW_OP[base + 0x0C] = op; RMW_OP[base + 0x14] = op; }
    }
})();
