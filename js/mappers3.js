// ============================================================================
// Further cartridge boards, part 3 (registered into MAPPER_CLASSES of mappers.js)
//
// Same conventions as js/mappers2.js (one function scope, only MAPPER_CLASSES is
// touched; mirroring 5 = mapper-defined nametables via ntMem / ntMap; bus
// conflicts AND the written value with the PRG ROM byte; boards without PRG
// RAM read open bus at $6000-$7FFF here).  Behaviour per the NESdev wiki page of
// each mapper, cross-checked with Mesen2 (SourMesen/Mesen2, Core/NES/Mappers);
// the header comment of each class says what follows which and what is left
// out.  Variants of boards that live in the mappers2.js scope are there: 72/92
// (Jaleco JF-17/JF-19 with the speech chip), 153 / 157 (Bandai LZ93D50 with
// WRAM / Datach) and 207 (Taito X1-005 nametables).
// ============================================================================
(function () {
    'use strict';

    // CPU open bus (last value on the data bus)
    function openBus(m, addr) {
        const cpu = m.nes && m.nes.cpu;
        return (cpu && typeof cpu.bus === 'number') ? cpu.bus & 0xFF : (addr >> 8) & 0xFF;
    }

    // ------------------------------------------------------------------------
    // Mappers 37 and 47 - Nintendo MMC3 multicarts.  MMC3 (Mapper4, revision
    // MMC3B) plus an outer bank latch written at $6000-$7FFF, only while the
    // MMC3's PRG RAM is enabled and not write-protected ($A001 bits 7/6; Mesen2
    // CanWriteToWorkRam).  No PRG RAM: $6000-$7FFF reads open bus.
    //  37 (Super Mario Bros. + Tetris + Nintendo World Cup), [.... .QBB]:
    //     PRG A17 = Q, PRG A16 = (B = 3) OR (Q AND MMC3 A16), PRG A15-A13 from
    //     the MMC3: 0-2 -> 64 KB at $00000, 3 -> 64 KB at $10000, 4-6 -> 128 KB
    //     at $20000, 7 -> 64 KB at $30000.  CHR A17 = Q (two 128 KB halves).
    //  47 (Super Spike V'Ball + Nintendo World Cup), [.... ...B]: 128 KB PRG
    //     and 128 KB CHR block B, MMC3 banking inside the block.
    // The latch is cleared at power-on and by the reset button (37: the CIC's
    // reset line per the wiki; 47: as Mesen2, the wiki says nothing) - the
    // `warmReset` hook of NES.reset().  Everything else is the Mapper4 code.
    // NESdev wiki.  Differs from Mesen2 for 37 value 7: the wiki's table and
    // gate equations give $30000, Mesen2 selects bank $20 (wraps to $00000).
    // Own assumption: at power-on the MMC3's RAM enable is on (Mapper4.reset),
    // so the latch is writable before the menu writes $A001.
    // ------------------------------------------------------------------------
    class MapperMmc3Multi extends Mapper4 {
        constructor(nes, id) {
            super(nes);
            this.id = id;
            this.outer = 0;
            this.regs6000 = true;       // the core syncs PPU and mapper clock before $6000-$7FFF writes
        }
        reset() { super.reset(); this.outer = 0; }
        warmReset() { this.outer = 0; this.updateBanks(); }
        setPrg8(slot, bank) {
            const q = this.outer;
            let b;
            if (this.id === 37) {
                const q2 = (q >> 2) & 1;
                const a16 = (q & 3) === 3 ? 1 : q2 & (bank >> 3);
                b = (bank & 7) | (a16 << 3) | (q2 << 4);
            } else {
                b = (bank & 15) | ((q & 1) << 4);
            }
            super.setPrg8(slot, b);
        }
        setChr1(slot, bank) {
            const hi = this.id === 37 ? (this.outer >> 2) & 1 : this.outer & 1;
            super.setChr1(slot, (bank & 0x7F) | (hi << 7));
        }
        cpuRead(addr) {
            if (addr >= 0x8000) return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
            return openBus(this, addr);
        }
        cpuWrite(addr, val) {
            if (addr >= 0x8000) { this.writeRegister(addr, val); return; }
            if (addr < 0x6000 || !this.prgRamEnabled || !this.prgRamWritable) return;
            this.outer = val & (this.id === 37 ? 7 : 1);
            this.updateBanks();
        }
        saveRegs() { const r = super.saveRegs(); r.outer = this.outer; return r; }
        loadRegs(r) { super.loadRegs(r); this.outer = (r.outer | 0) & (this.id === 37 ? 7 : 1); }
    }
    class Mapper37 extends MapperMmc3Multi { constructor(nes) { super(nes, 37); } }
    class Mapper47 extends MapperMmc3Multi { constructor(nes) { super(nes, 47); } }

    // ------------------------------------------------------------------------
    // Mapper 77 - Irem LROG017 (Napoleon Senki).  $8000-$FFFF [CCCC PPPP], bus
    // conflicts: 32 KB PRG bank P, 2 KB CHR ROM bank C at PPU $0000-$07FF.  An
    // 8 KB RAM: its 2 KB pages 1-3 are fixed CHR RAM at $0800-$1FFF, page 0 is
    // the nametable memory at $2000-$27FF; $2800-$2FFF is the console's CIRAM
    // (both pages) - four distinct nametables.  The RAM lives behind the CIRAM
    // in `ntMem` ([CIRAM 4 KB | RAM 8 KB], mirroring 5): $2000/$2400 -> RAM page
    // 0, $2800/$2C00 -> CIRAM 0/1.  No PRG RAM.  NESdev wiki; Mesen2 IremLrog017
    // (6 KB CHR RAM + four-screen) gives the same picture.  Without CHR ROM in
    // the file $0000-$07FF is 2 KB banks of 8 KB CHR RAM (own fallback).
    // Left out: $3000-$3EFF (open bus on the board) mirrors $2000-$2EFF here.
    // ------------------------------------------------------------------------
    class Mapper77 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 77;
            this.reg = 0;
            this.ntMem = new Uint8Array(4096 + 8192);     // see PPU.setNametableMemory
            this.ram = this.ntMem.subarray(4096);
            this.ntMap = new Int32Array([4096, 4096 + 0x400, 0, 0x400]);
            this.ntReadOnly = 0;
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            super.load(prgRom, chrRom, mirroring, fourScreen);
            this.prgRamEnabled = false;
            this.mirroring = 5;
        }
        reset() { this.reg = 0; this.ram.fill(0); }
        updateBanks() {
            this.setPrg32(this.reg & 0x0F);
            const c = this.reg >> 4;
            this.setChr1(0, c * 2); this.setChr1(1, c * 2 + 1);
        }
        writeRegister(addr, val) {
            this.reg = val & this.cpuRead(addr);
            this.updateBanks();
        }
        cpuRead(addr) {
            if (addr >= 0x8000) return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
            return openBus(this, addr);
        }
        ppuRead(addr) {
            addr &= 0x1FFF;
            if (addr < 0x800) return this.chrData[this.chrMap[addr >> 10] + (addr & 0x3FF)];
            return this.ram[addr];
        }
        ppuWrite(addr, val) {
            addr &= 0x1FFF;
            if (addr >= 0x800) this.ram[addr] = val;
            else if (this.chrWritable) this.chrData[this.chrMap[addr >> 10] + (addr & 0x3FF)] = val;
        }
        saveRegs() { return { reg: this.reg, ram: stateArray(this.ram) }; }
        loadRegs(r) {
            this.reg = r.reg & 0xFF;
            this.ram.fill(0);
            if (isStateArray(r.ram) && r.ram.length === this.ram.length) this.ram.set(r.ram);
            this.mirroring = 5;
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 96 - Bandai Oeka Kids.  $8000-$FFFF [.... .CPP], bus conflicts:
    // 32 KB PRG bank P, C = outer 16 KB half of the 32 KB CHR RAM.  PPU $1000-
    // $1FFF: 4 KB page C*4+3.  PPU $0000-$0FFF: page C*4+N, where N = PPU A9-A8
    // latched when the PPU address enters $2000-$2FFF from anywhere else (a
    // nametable fetch after a pattern fetch, a $2006 write, a $2007 access or
    // increment; $3xxx does not count).  Hardwired vertical mirroring.
    // The address is seen through the PPU fetch hooks (setExtHook: ntFetch /
    // atFetch / bgRead / sprRead / busRead and $2007 nametable accesses) while
    // rendering, and through `ppuAddr` (PPU.setAddrHook: v after $2006, around
    // $2007 accesses, when rendering is switched off and at the start of
    // vblank, where the PPU puts v back on the bus) otherwise.
    // NESdev wiki; the latch rule ((last & $3000) != $2000 and (addr & $3000)
    // = $2000) and the logical page numbers as Mesen2 OekaKids (the wiki's NOR
    // wiring only permutes the physical RAM pages, which software cannot see).
    // Wiki over Mesen2: the sprite pattern fetches use N = 0 (the wiki: "the CC
    // bits are clear during sprite dummy nametable fetches"; Mesen2 latches the
    // garbage fetch address).  Left out: the tablet (controller) itself; the
    // bus at the start of vblank is updated at dot 1 of line 241 (one line late).
    // ------------------------------------------------------------------------
    class Mapper96 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 96;
            this.reg = 0;
            this.inner = 0;          // latched PPU A9-A8
            this.lastAddr = 0;       // previous PPU bus address
            this.lineIrq = false;    // fetch hook: no scanline detection wanted
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            if (!(chrRom && chrRom.length > 0)) this.chrRam = new Uint8Array(32768);
            super.load(prgRom, chrRom, mirroring, false);
            this.prgRamEnabled = false;
            this.mirroring = 1;
        }
        reset() { this.reg = 0; this.inner = 0; this.lastAddr = 0; }
        updateBanks() {
            this.setPrg32(this.reg & 3);
            const o = this.reg & 4;
            this.setChr4(0, o | this.inner);
            this.setChr4(1, o | 3);
        }
        writeRegister(addr, val) {
            this.reg = val & this.cpuRead(addr);
            this.updateBanks();
        }
        cpuRead(addr) {
            if (addr >= 0x8000) return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
            return openBus(this, addr);
        }
        // the PPU address bus changed to `addr` (14 bits)
        ppuAddr(addr) {
            if ((addr & 0x3000) === 0x2000 && (this.lastAddr & 0x3000) !== 0x2000) {
                const n = (addr >> 8) & 3;
                if (n !== this.inner) { this.inner = n; this.setChr4(0, (this.reg & 4) | n); }
            }
            this.lastAddr = addr;
        }
        // ---- PPU fetch hooks (setExtHook) ----
        ntFetch(v) {
            const a = 0x2000 | (v & 0x0FFF);
            this.ppuAddr(a);
            const ppu = this.nes.ppu;
            return ppu.ntMem[ppu.mirrorAddress(a)];
        }
        atFetch(v) {
            const a = 0x23C0 | (v & 0x0C00) | ((v >> 4) & 0x38) | ((v >> 2) & 0x07);
            this.ppuAddr(a);
            const ppu = this.nes.ppu;
            let at = ppu.ntMem[ppu.mirrorAddress(a)];
            if (v & 0x40) at >>= 4;
            if (v & 2) at >>= 2;
            return at & 3;
        }
        bgRead(addr) {
            this.lastAddr = addr;
            return this.chrData[this.chrMap[addr >> 10] + (addr & 0x3FF)];
        }
        sprRead(addr) {
            if (this.inner !== 0) { this.inner = 0; this.setChr4(0, this.reg & 4); }
            this.lastAddr = addr;
            return this.chrData[this.chrMap[addr >> 10] + (addr & 0x3FF)];
        }
        busRead(addr) { this.ppuAddr(addr); }
        ntRead(addr) {
            const ppu = this.nes.ppu;
            return ppu.ntMem[ppu.mirrorAddress(addr)];
        }
        ntWrite(addr, val) {
            const ppu = this.nes.ppu;
            ppu.ntMem[ppu.mirrorAddress(addr)] = val;
        }
        saveRegs() { return { reg: this.reg, inner: this.inner, lastAddr: this.lastAddr }; }
        loadRegs(r) { this.reg = r.reg & 7; this.inner = r.inner & 3; this.lastAddr = r.lastAddr & 0x3FFF; this.mirroring = 1; }
    }

    // ------------------------------------------------------------------------
    // Mapper 155 - MMC1A.  The MMC1 code (Mapper1) with the two MMC1A
    // differences of the NESdev wiki: PRG RAM is always enabled ($E000 bit 4
    // is no RAM disable), and $E000 bit 4 = 1 in the 16 KB PRG modes lets
    // bit 3 drive PRG A17 directly - the fixed bank is then $00 / $07 inside
    // the 128 KB half bit 3 selects (bank 0 at $8000 in mode 2, bank 7 at $C000
    // in mode 3) instead of the first / last bank of the ROM.
    // Mesen2 MMC1_155 only drops the RAM disable; the A17 bypass is from the
    // wiki ("fixed bank only affects A16..A14, bit 3 directly controls A17").
    // Left out (as for mapper 1): SxROM boards with CHR-line PRG/RAM banking.
    // ------------------------------------------------------------------------
    class Mapper155 extends Mapper1 {
        constructor(nes) { super(nes); this.id = 155; }
        updateBanks() {
            super.updateBanks();
            this.prgRamEnabled = true;
            const p = this.prgBank, mode = (this.control >> 2) & 3;
            if ((p & 0x10) === 0) return;
            if (mode === 2) this.setPrg16(0, p & 8);
            else if (mode === 3) this.setPrg16(1, (p & 8) | 7);
        }
    }

    Object.assign(MAPPER_CLASSES, {
        37: Mapper37, 47: Mapper47, 77: Mapper77, 96: Mapper96, 155: Mapper155
    });
})();
