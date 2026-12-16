// ============================================================================
// Further cartridge boards, part 4: modern homebrew mappers 28, 30, 31, 111, 218
// (registered into MAPPER_CLASSES of mappers.js).
//
// Own function scope like mappers2.js; the helpers below are copies of the
// private ones there.  Behaviour per the NESdev wiki page of each board
// ("INES Mapper 028", "UNROM 512", "INES Mapper 031", "GTROM", "INES Mapper 218"),
// cross-checked against Mesen2 (Core/NES/Mappers/Homebrew).  The header comment
// of each class names its registers and what is left out.
//
// Conventions (see mappers.js / mappers2.js): mirroring 0 = horizontal,
// 1 = vertical, 2 = single-screen lower, 3 = single-screen upper, 5 =
// mapper-defined (ntMap, see PPU.setNametableMemory).  Boards without PRG RAM
// have prgRamEnabled = false.
//
// Optional core input: `mapper.headerFlags6` (iNES flags 6 as in the file).  The
// loader folds header bit 3 into "four-screen" and drops bit 0 in that case,
// but mappers 30 and 218 need both bits (bit 3 set: bit 0 chooses between
// single-screen / four-screen resp. CIRAM A12 / A13).  nes.js does not provide
// the property yet (a one-line change before `mapper.load`); without it the
// boards assume bit 0 = 0 (30: single-screen switchable, 218: CIRAM A10 = PPU A12).
// ============================================================================
(function () {
    'use strict';

    // CPU open bus (last value on the data bus)
    function openBus(m, addr) {
        const cpu = m.nes && m.nes.cpu;
        return (cpu && typeof cpu.bus === 'number') ? cpu.bus & 0xFF : (addr >> 8) & 0xFF;
    }

    // ---- savestate helpers ----
    // spec: { key: mask } - mask > 0: number & mask; 0: boolean.  Typed arrays
    // are copied element-wise (masked).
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
            } else {
                m[k] = (v | 0) & mask;
            }
        }
    }

    function nametablesChanged(m) {
        if (m.nes && m.nes.ppu) m.nes.ppu.nametablesChanged();
    }

    // ========================================================================
    // SST39SF040 flash chip (mappers 30 and 111): command state machine, the
    // diff against the original ROM, and the battery / savestate encodings.
    //
    // Commands (Mesen2 FlashSST39SF040.h, SST datasheet; the unlock addresses
    // compare chip address bits A14-A0 only, so the 32 KB / 16 KB bank does not
    // matter): $5555=$AA, $2AAA=$55, then at $5555
    //   $A0 + byte at any address - program: the cell can only lose bits (AND);
    //   $80, $5555=$AA, $2AAA=$55, then $5555=$10 - chip erase (all $FF), or
    //        any address=$30 - sector erase (4 KB, $FF);
    //   $90 - software ID mode: reads return $BF at offset 0 and $B7 at offset 1
    //        (offsets taken from the low 9 address bits as in Mesen2, other
    //        offsets $FF); $F0 (as a first write, or after the unlock) leaves it.
    // A wrong write inside a sequence returns to the idle state (as Mesen2); a
    // first-cycle byte other than $AA at $5555 is ignored, except $F0 (exit ID).
    // Programs and erases finish instantly (the wiki's "read until it returns
    // the data twice" succeeds at once; no toggle bits).  ROM size < chip size:
    // addresses beyond the image are ignored.
    //
    // Persistence: the front end stores `batteryExtra` as a fixed-size byte
    // string.  To keep it small only modified 4 KB sectors are kept - sectors
    // whose content differs from the ROM image as loaded - in at most FL_CAP
    // slots (lowest sector numbers first; more modified sectors than slots are
    // not persisted, savestates always carry all of them).  Format, length
    // 4 + cap * 2 + cap * 4096 bytes (cap = min(sectors, 16)):
    //   [0..1] "FS" ($46 $53)   [2] format version 1   [3] cap
    //   [4 + 2*i, 5 + 2*i]  slot i: little-endian (sector number + 1), 0 = unused
    //   [4 + 2*cap + 4096*i ...] slot i: the 4096 bytes of that sector
    // Without any modified sector the whole buffer is zero.  Loading it
    // (FlashSave.set) first restores the ROM image, then copies the listed
    // sectors in; a buffer with another magic / version is ignored.
    // ========================================================================
    const FL_SECTOR = 4096, FL_CAP = 16;
    const FL_IDLE = 0, FL_WRITE = 1, FL_ERASE = 2;

    // The save buffer handed to the front end: a plain Uint8Array whose set()
    // (how main.js loads battery bytes) is reported to the chip.
    class FlashSave extends Uint8Array {
        static get [Symbol.species]() { return Uint8Array; }
        set(src, offset) {
            super.set(src, offset);
            if (this.onSet) this.onSet();
        }
    }

    class FlashChip {
        constructor(data) {
            this.data = data;                    // the cartridge's prgRom, modified in place
            this.size = data.length;
            this.orig = data.slice();            // ROM image as loaded
            this.sectors = this.size >> 12;
            this.cap = Math.min(this.sectors, FL_CAP);
            this.mode = FL_IDLE; this.cycle = 0; this.softwareId = false;
            this.version = 0;                    // counts content changes
            this.changedVersion = -1; this.changedList = [];
            this.saveBuf = null; this.saveVersion = -1;
        }

        // value of a read at `addr` while in software ID mode, else -1
        read(addr) {
            if (!this.softwareId) return -1;
            switch (addr & 0x1FF) {
                case 0: return 0xBF;
                case 1: return 0xB7;
                default: return 0xFF;
            }
        }

        resetState() { this.mode = FL_IDLE; this.cycle = 0; }

        // write at chip address `addr` (offset into the ROM image)
        write(addr, value) {
            const cmd = addr & 0x7FFF;
            if (this.mode === FL_IDLE) {
                if (this.cycle === 0) {
                    if (cmd === 0x5555 && value === 0xAA) this.cycle = 1;
                    else if (value === 0xF0) { this.resetState(); this.softwareId = false; }
                } else if (this.cycle === 1 && cmd === 0x2AAA && value === 0x55) {
                    this.cycle = 2;
                } else if (this.cycle === 2 && cmd === 0x5555) {
                    this.cycle = 3;
                    switch (value) {
                        case 0x80: this.mode = FL_ERASE; break;
                        case 0x90: this.resetState(); this.softwareId = true; break;
                        case 0xA0: this.mode = FL_WRITE; break;
                        case 0xF0: this.resetState(); this.softwareId = false; break;
                    }
                } else {
                    this.cycle = 0;
                }
            } else if (this.mode === FL_WRITE) {
                if (addr < this.size) {
                    const o = this.data[addr], n = o & value;
                    if (n !== o) { this.data[addr] = n; this.version++; }
                }
                this.resetState();
            } else {                                 // FL_ERASE
                if (this.cycle === 3) {
                    if (cmd === 0x5555 && value === 0xAA) this.cycle = 4; else this.resetState();
                } else if (this.cycle === 4) {
                    if (cmd === 0x2AAA && value === 0x55) this.cycle = 5; else this.resetState();
                } else {
                    if (cmd === 0x5555 && value === 0x10) {
                        this.data.fill(0xFF);
                        this.version++;
                    } else if (value === 0x30) {
                        const base = addr - (addr & (FL_SECTOR - 1));
                        if (base + FL_SECTOR <= this.size) {
                            this.data.fill(0xFF, base, base + FL_SECTOR);
                            this.version++;
                        }
                    }
                    this.resetState();
                }
            }
        }

        sectorDiffers(s) {
            const d = this.data, o = this.orig;
            for (let i = s << 12, e = i + FL_SECTOR; i < e; i++) if (d[i] !== o[i]) return true;
            return false;
        }

        // sorted numbers of the sectors that differ from the ROM image (cached per version)
        changed() {
            if (this.changedVersion !== this.version) {
                const list = [];
                for (let s = 0; s < this.sectors; s++) if (this.sectorDiffers(s)) list.push(s);
                this.changedList = list;
                this.changedVersion = this.version;
            }
            return this.changedList;
        }

        // Back to the ROM image, then `entries` ([sector, bytes]) on top.
        restoreSectors(entries) {
            for (const s of this.changed()) this.data.set(this.orig.subarray(s << 12, (s << 12) + FL_SECTOR), s << 12);
            for (const [s, bytes] of entries) this.data.set(bytes, s << 12);
            this.version++;
            this.saveVersion = -1;
        }

        // ---- battery bytes ----
        saveBuffer() {
            if (!this.saveBuf) {
                this.saveBuf = new FlashSave(4 + this.cap * (2 + FL_SECTOR));
                this.saveBuf.onSet = () => this.applySave();
            }
            if (this.saveVersion !== this.version) {
                const b = this.saveBuf, cap = this.cap, list = this.changed();
                b.fill(0);
                if (list.length) { b[0] = 0x46; b[1] = 0x53; b[2] = 1; b[3] = cap; }
                for (let i = 0; i < cap && i < list.length; i++) {
                    const s = list[i];
                    b[4 + 2 * i] = (s + 1) & 0xFF; b[5 + 2 * i] = (s + 1) >> 8;
                    Uint8Array.prototype.set.call(b, this.data.subarray(s << 12, (s << 12) + FL_SECTOR), 4 + 2 * cap + i * FL_SECTOR);   // not FlashSave.set: that loads
                }
                this.saveVersion = this.version;
            }
            return this.saveBuf;
        }

        applySave() {
            const b = this.saveBuf, cap = this.cap;
            this.saveVersion = -1;                  // the buffer is rewritten from the content next time
            if (!b[0] && !b[1] && !b[2] && !b[3]) { this.restoreSectors([]); return true; }     // nothing modified
            if (b[0] !== 0x46 || b[1] !== 0x53 || b[2] !== 1 || b[3] !== cap) return false;
            const entries = [], seen = new Set();
            for (let i = 0; i < cap; i++) {
                const s = (b[4 + 2 * i] | (b[5 + 2 * i] << 8)) - 1;
                if (s < 0 || s >= this.sectors || seen.has(s)) continue;
                seen.add(s);
                const at = 4 + 2 * cap + i * FL_SECTOR;
                entries.push([s, b.slice(at, at + FL_SECTOR)]);
            }
            this.restoreSectors(entries);
            return true;
        }

        // ---- savestate: chip state + every modified sector (an all-$FF sector as the number 255) ----
        saveState() {
            const sectors = this.changed().map(s => {
                const part = this.data.subarray(s << 12, (s << 12) + FL_SECTOR);
                return [s, part.every(v => v === 0xFF) ? 255 : stateArray(part)];
            });
            return { mode: this.mode, cycle: this.cycle, softwareId: this.softwareId, sectors };
        }
        loadState(r) {
            r = r || {};
            const entries = [];
            if (Array.isArray(r.sectors)) {
                for (const e of r.sectors) {
                    if (!Array.isArray(e)) continue;
                    const s = e[0] | 0;
                    if (s < 0 || s >= this.sectors) continue;
                    if (isStateArray(e[1])) {
                        const bytes = new Uint8Array(FL_SECTOR);
                        const n = Math.min(FL_SECTOR, e[1].length);
                        for (let i = 0; i < n; i++) bytes[i] = e[1][i] & 0xFF;
                        entries.push([s, bytes]);
                    } else {
                        entries.push([s, new Uint8Array(FL_SECTOR).fill(0xFF)]);
                    }
                }
            }
            this.restoreSectors(entries);
            this.mode = (r.mode | 0) === FL_WRITE ? FL_WRITE : (r.mode | 0) === FL_ERASE ? FL_ERASE : FL_IDLE;
            this.cycle = Math.min(5, Math.max(0, r.cycle | 0));
            this.softwareId = !!r.softwareId;
        }
    }
    const EMPTY_BATTERY = new Uint8Array(0);

    // ------------------------------------------------------------------------
    // Mapper 28 - Action 53 (multicart of homebrew games).  Register select at
    // $5000-$5FFF (write): bit 7 and bit 0 pick the register ($00, $01, $80,
    // $81); data at $8000-$FFFF (no bus conflicts):
    //   $00 [...M ..CC] 8 KB CHR RAM bank (32 KB); M = mirroring bit 0
    //   $01 [...M BBBB] inner PRG bank; M = mirroring bit 0
    //   $80 [..SS PPMM] SS outer size (32/64/128/256 KB), PP PRG mode (0,1 32 KB;
    //       2 $8000 fixed, $C000 switchable; 3 $8000 switchable, $C000 fixed),
    //       MM mirroring (0/1 one-screen lower/upper, 2 vertical, 3 horizontal)
    //   $81 [BBBB BBBB] outer PRG bank (16 KB units x 2)
    // M of $00/$01 and bit 0 of $80 are the same flip-flop; it only shows in the
    // one-screen modes (MM 0 and 1 take their A10 from it).  PRG bank numbers per
    // the wiki's table (outer bits above the outer size, inner bits below; the
    // fixed half always passes all outer bits).  Power-on: $C000 = the last
    // 16 KB, $8000 = the one before (regs $80 = $0C, $81 = $FF - own choice, the
    // wiki only states the last bank at $C000); reset keeps everything.
    // Left out: the unreleased write to $4444.  Bank numbers wrap by modulo of the
    // ROM size (hardware ignores the unused high address lines), so the power-on
    // "last bank" is exact for power-of-two ROM sizes only.  A CHR ROM in the
    // file is banked like the RAM would be.
    // ------------------------------------------------------------------------
    class Mapper28 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 28;
            this.regs = new Uint8Array(4);
            this.sel = 0; this.mirBit = 0;
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            if (!(chrRom && chrRom.length > 0)) this.chrRam = new Uint8Array(32768);
            super.load(prgRom, chrRom, mirroring, false);
            this.prgRamEnabled = false;
        }
        reset() {
            this.regs[0] = 0; this.regs[1] = 0; this.regs[2] = 0x0C; this.regs[3] = 0xFF;
            this.sel = 0; this.mirBit = 0;
        }
        updateBanks() {
            const r = this.regs;
            const mode = (r[2] >> 2) & 3, size = (r[2] >> 4) & 3;
            const outer = r[3] << 1, inner = r[1] & 15;
            const om = [0x1FE, 0x1FC, 0x1F8, 0x1F0][size], im = [1, 3, 7, 15][size];
            if (mode & 2) {
                const sw = (outer & om) | (inner & im), fixed = outer & 0x1FE;
                if (mode === 2) { this.setPrg16(0, fixed); this.setPrg16(1, sw); }
                else { this.setPrg16(0, sw); this.setPrg16(1, fixed | 1); }
            } else {
                const p = inner << 1;
                this.setPrg16(0, (outer & om) | (p & im));
                this.setPrg16(1, (outer & om) | ((p | 1) & im));
            }
            this.setChr8(r[0] & 3);
            let m = r[2] & 3;
            if (!(m & 2)) m = this.mirBit;
            this.mirroring = [2, 3, 1, 0][m];
        }
        cpuWrite(addr, val) {
            if (addr >= 0x8000) {
                const s = this.sel;
                if (s <= 1) this.mirBit = (val >> 4) & 1;
                else if (s === 2) this.mirBit = val & 1;
                this.regs[s] = val;
                this.updateBanks();
            } else if (addr >= 0x5000 && addr < 0x6000) {
                this.sel = ((val & 0x80) >> 6) | (val & 1);
            }
        }
        saveRegs() { return saveKeys(this, Mapper28.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper28.KEYS); }
    }
    Mapper28.KEYS = { regs: 0xFF, sel: 3, mirBit: 1 };

    // ------------------------------------------------------------------------
    // Mapper 30 - UNROM 512 (RetroUSB / InfiniteNESLives), NES 2.0 submappers 0-4.
    // 16 KB PRG at $8000 (last fixed at $C000), 32 KB CHR RAM in 8 KB banks.
    // Latch [NCCP PPPP]: P 16 KB bank, C CHR RAM bank, N nametable control.
    // Where the latch lives and the bus conflicts per submapper (wiki):
    //   0: $8000-$FFFF with bus conflicts, but with the battery bit: $C000-$FFFF,
    //      no conflicts, flash; 1: $C000-$FFFF, no conflicts (flash with battery);
    //   2: $8000-$FFFF, bus conflicts (the battery bit has no flash effect);
    //   3: $C000-$FFFF, no conflicts, N = horizontal (0) / vertical (1) mirroring
    //      instead of the header (Mega Man II 30th anniversary);
    //   4: $C000-$FFFF, no conflicts, LEDs at $8000-$BFFF (ignored; flash with battery).
    // Mirroring from header bits 3 and 0 (submappers 0-2, 4): 00 horizontal, 01
    // vertical, 10 one-screen switchable by N (0 lower, 1 upper), 11 four-screen:
    // $2000-$2FFF are the last 8 KB of the CHR RAM ($2000-$2FFF = RAM $6000-$6FFF,
    // shared with CHR bank 3).  Bit 0 with bit 3 set needs `headerFlags6` (see the
    // top of the file); without it bit 3 means one-screen.
    // Self-flashing (battery bit set, submappers 0, 1, 4): writes to $8000-$BFFF
    // go to the SST39SF040 (FlashChip above; chip address = bank << 14 | A13-A0)
    // and in software ID mode reads of $8000-$FFFF return the ID.  The changed
    // sectors persist through `batteryExtra` (format at FlashChip) and savestates.
    // Four-screen: $3000-$3EFF is separate scratch RAM = RAM $7000-$7EFF (ntHigh;
    // the wiki names the RAM but not its address, this is the straight wiring).
    // Left out: the LED register; CHR ROM in the
    // file is ignored (the board has none); the CHR RAM size of NES 2.0 headers
    // (always 32 KB); real flash timing.
    // ------------------------------------------------------------------------
    class Mapper30 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 30;
            this.reg = 0;
            this.flash = null;
            this.busConflicts = false;
            this.regStart = 0x8000;
            this.variant = 0;                // 0 fixed header mirroring, 1 one-screen by N, 2 four-screen, 3 submapper 3
            this.ntMem = null;
            this.ntMap = new Int32Array(4);
            this.ntReadOnly = 0;
            this.ntHigh = 0;
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            const sub = this.submapper | 0, bat = !!this.battery;
            this.busConflicts = (sub === 0 && !bat) || sub === 2;
            this.regStart = ((sub === 0 && !bat) || sub === 2) ? 0x8000 : 0xC000;
            const flashOn = bat && (sub === 0 || sub === 1 || sub >= 4);
            if (flashOn) prgRom = prgRom.slice();            // the chip is modified in place
            const f6 = typeof this.headerFlags6 === 'number' ? this.headerFlags6 : -1;
            if (sub === 3) this.variant = 3;
            else if (fourScreen) this.variant = (f6 >= 0 && (f6 & 1)) ? 2 : 1;
            else this.variant = 0;
            this.ntMem = new Uint8Array(4096 + 32768);       // [CIRAM 4 KB | 32 KB CHR RAM]
            this.chrRam = this.ntMem.subarray(4096);
            super.load(prgRom, null, mirroring, false);
            this.chrData = this.ntMem;
            this.prgRamEnabled = false;
            this.flash = flashOn ? new FlashChip(this.prgRom) : null;
            this.updateBanks();
        }
        get batteryRam() { return EMPTY_BATTERY; }
        get batteryExtra() { return this.flash ? this.flash.saveBuffer() : null; }
        reset() { this.reg = 0; }
        updateBanks() {
            const reg = this.reg;
            this.setPrg16(0, reg & 0x1F);
            this.setPrg16(1, this.prgBanks16 - 1);
            const c = (reg >> 5) & 3;
            for (let i = 0; i < 8; i++) this.chrMap[i] = 4096 + (((c << 3) + i) << 10);
            switch (this.variant) {
                case 1: this.mirroring = 2 + (reg >> 7); break;
                case 3: this.mirroring = (reg & 0x80) ? 1 : 0; break;
                case 2:
                    for (let i = 0; i < 4; i++) this.ntMap[i] = 4096 + 0x6000 + (i << 10);
                    this.ntHigh = 4096 + 0x7000;
                    this.mirroring = 5;
                    nametablesChanged(this);
                    break;
            }
        }
        cpuRead(addr) {
            if (addr >= 0x8000) {
                if (this.flash) {
                    const v = this.flash.read(addr);
                    if (v >= 0) return v;
                }
                return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
            }
            return 0;
        }
        writeRegister(addr, val) {
            if (this.flash && addr < 0xC000) {
                this.flash.write((((this.reg & 0x1F) % this.prgBanks16) << 14) | (addr & 0x3FFF), val);
                return;
            }
            if (addr < this.regStart) return;
            if (this.busConflicts) val &= this.cpuRead(addr);
            this.reg = val;
            this.updateBanks();
        }
        saveRegs() { return { reg: this.reg, flash: this.flash ? this.flash.saveState() : null }; }
        loadRegs(r) {
            this.reg = r.reg & 0xFF;
            if (this.flash) this.flash.loadState(r.flash);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 31 - NSF-style 4 KB PRG banking (2A03 Puritans, Famicompo Pico, ...).
    // $5000-$5FFF (canonical $5FF8-$5FFF) write: address bits 2-0 pick the 4 KB
    // slot at $8000 + n * $1000, the data byte is the 4 KB bank number (up to
    // 1 MB).  Power-on: $5FFF = $FF (last bank at $F000), the other slots 0 (own
    // choice; unspecified); reset keeps the banks.  No PRG RAM, no bus
    // conflicts, no CHR banking (8 KB CHR RAM, or the file's CHR ROM), mirroring
    // from the header.  Bank numbers wrap by modulo of the ROM size.
    // ------------------------------------------------------------------------
    class Mapper31 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 31;
            this.bank = new Uint8Array(8);
            this.prg4 = new Int32Array(8);
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            super.load(prgRom, chrRom, mirroring, fourScreen);
            this.prgRamEnabled = false;
        }
        reset() { this.bank.fill(0); this.bank[7] = 0xFF; }
        updateBanks() {
            const n = this.prgRom.length >> 12;
            for (let i = 0; i < 8; i++) this.prg4[i] = (this.bank[i] % n) << 12;
            this.setChr8(0);
        }
        cpuRead(addr) {
            if (addr >= 0x8000) return this.prgRom[this.prg4[(addr >> 12) & 7] + (addr & 0xFFF)];
            return 0;
        }
        cpuWrite(addr, val) {
            if (addr >= 0x5000 && addr < 0x6000) {
                this.bank[addr & 7] = val;
                this.updateBanks();
            }
        }
        saveRegs() { return saveKeys(this, Mapper31.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper31.KEYS); }
    }
    Mapper31.KEYS = { bank: 0xFF };

    // ------------------------------------------------------------------------
    // Mapper 111 - GTROM / Cheapocabra (Membler Industries).  Latch at $5000-$5FFF
    // and $7000-$7FFF (write) [GRNC PPPP]: P 32 KB PRG bank (16 x 32 KB), C one
    // of two 8 KB CHR RAM pages, N one of two 8 KB nametable RAM pages (the four
    // nametables are separate RAM, always "four-screen"; the console's CIRAM is
    // unused), G / R LEDs (ignored).  No bus conflicts.  Reading $5000-$5FFF
    // writes the open bus value into the latch (as the wiki says, also for the
    // dummy reads of indexed addressing); Mesen2 does that for $7000-$7FFF too -
    // left out here, because the debugger peeks $6000-$7FFF through cpuRead
    // and would change the latch.  Power-on latch 0 (the wiki gives none).
    // Flash: the SST39SF040 of FlashChip is the PRG ROM; writes to $8000-$FFFF
    // are commands (chip address = bank << 15 | A14-A0, so $D555 / $AAAA are the
    // unlock addresses), reads of $8000-$FFFF return the ID in software ID mode.
    // Always a "battery" board here (the front end persists the changed sectors
    // through `batteryExtra`; format at FlashChip) and in savestates.
    // $3000-$3EFF is separate "bonus RAM", the upper 4 KB of the nametable page
    // (ntHigh); its last 256 bytes lie under the palette and cannot be written.
    // Left out: CHR ROM in the file (ignored; the board has none), the GTMP3 serial audio (bit 7), real flash timing.
    // ------------------------------------------------------------------------
    class Mapper111 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 111;
            this.reg = 0;
            this.flash = null;
            this.regs6000 = true;                // $7000-$7FFF are registers
            this.ntMem = null;
            this.ntMap = new Int32Array(4);
            this.ntReadOnly = 0;
            this.ntHigh = 0;
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            this.chrRam = new Uint8Array(16384);
            this.ntMem = new Uint8Array(4096 + 16384);       // [CIRAM 4 KB (unused) | NT RAM page 0 | page 1, 8 KB each]
            super.load(prgRom.slice(), null, mirroring, false);
            this.prgRamEnabled = false;
            this.battery = true;
            this.flash = new FlashChip(this.prgRom);
            this.updateBanks();
        }
        get batteryRam() { return EMPTY_BATTERY; }
        get batteryExtra() { return this.flash ? this.flash.saveBuffer() : null; }
        reset() { this.reg = 0; }
        updateBanks() {
            const reg = this.reg;
            this.setPrg32(reg & 15);
            this.setChr8((reg >> 4) & 1);
            const base = 4096 + ((reg >> 5) & 1) * 8192;
            for (let i = 0; i < 4; i++) this.ntMap[i] = base + (i << 10);
            this.ntHigh = base + 4096;
            this.mirroring = 5;
            nametablesChanged(this);
        }
        cpuRead(addr) {
            if (addr >= 0x8000) {
                if (this.flash) {
                    const v = this.flash.read(addr);
                    if (v >= 0) return v;
                }
                return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
            }
            return openBus(this, addr);
        }
        // reads of $5000-$5FFF latch the open bus (the core calls this for $4020-$5FFF)
        readLow(addr) {
            if (addr >= 0x5000) {
                const nes = this.nes;
                if (nes && typeof nes.syncPPU === 'function') nes.syncPPU();
                this.reg = openBus(this, addr);
                this.updateBanks();
                if (nes && typeof nes.updateEventCycle === 'function') nes.updateEventCycle();
            }
            return -1;
        }
        cpuWrite(addr, val) {
            if (addr >= 0x8000) {
                this.flash.write((((this.reg & 15) << 15) | (addr & 0x7FFF)) % this.prgRom.length, val);
            } else if ((addr >= 0x5000 && addr < 0x6000) || addr >= 0x7000) {
                this.reg = val;
                this.updateBanks();
            }
        }
        saveRegs() {
            return {
                reg: this.reg,
                ntRam: stateArray(this.ntMem.subarray(4096)),
                flash: this.flash.saveState()
            };
        }
        loadRegs(r) {
            this.reg = r.reg & 0xFF;
            const nt = this.ntMem.subarray(4096);
            nt.fill(0);
            if (isStateArray(r.ntRam)) {
                const n = Math.min(nt.length, r.ntRam.length);
                for (let i = 0; i < n; i++) nt[i] = r.ntRam[i] & 0xFF;
            }
            this.flash.loadState(r.flash);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 218 - Magic Floor.  PRG ROM only (up to 32 KB, NROM style), no CHR
    // chip: the console's 2 KB nametable RAM (CIRAM) is the pattern memory too.
    // CIRAM A10 is wired to one PPU address line, chosen by the header:
    //   flags 6 bit 3 = 0: bit 0 = 1 PPU A10 (vertical mirroring), 0 PPU A11
    //     (horizontal); two screens, the 2 KB are also pattern memory:
    //     pattern address a -> CIRAM[(a & $3FF) | (a on that line) << 10];
    //   bit 3 = 1: bit 0 = 0 PPU A12 (one-screen, lower page; patterns at
    //     $0000-$0FFF share it, $1000-$1FFF are the upper 1 KB), bit 0 = 1 PPU
    //     A13 (one-screen, upper page; all pattern reads hit the lower 1 KB).
    // So $0000-$1FFF reads / writes go to ppu.vram (and so to the same bytes as
    // the nametables), saved by the PPU.  Bit 0 with bit 3 set needs
    // `headerFlags6` (see the top of the file); without it A12 is assumed.
    // Left out: the nametable mirror at $3000-$3EFF follows the PPU's own
    // $2000-$2EFF mirror, so with the A12 / A13 wirings it does not reach the
    // other page (hardware: A12 high there); PRG RAM is not present.
    // ------------------------------------------------------------------------
    class Mapper218 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 218;
            this.line = 10;              // the PPU address line CIRAM A10 follows
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            const f6 = typeof this.headerFlags6 === 'number' ? this.headerFlags6 : -1;
            if (fourScreen) this.line = (f6 >= 0 && (f6 & 1)) ? 13 : 12;
            else this.line = mirroring === 1 ? 10 : 11;
            super.load(prgRom, null, mirroring, false);
            this.prgRamEnabled = false;
            this.mirroring = fourScreen ? (this.line === 13 ? 3 : 2) : (mirroring === 1 ? 1 : 0);
        }
        updateBanks() { this.setPrg32(0); }
        cpuRead(addr) {
            if (addr >= 0x8000) return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
            return 0;
        }
        ppuRead(addr) {
            addr &= 0x1FFF;
            return this.nes.ppu.vram[(addr & 0x3FF) | (((addr >> this.line) & 1) << 10)];
        }
        ppuWrite(addr, val) {
            addr &= 0x1FFF;
            this.nes.ppu.vram[(addr & 0x3FF) | (((addr >> this.line) & 1) << 10)] = val;
        }
    }

    Object.assign(MAPPER_CLASSES, {
        28: Mapper28,
        30: Mapper30,
        31: Mapper31,
        111: Mapper111,
        218: Mapper218
    });
})();
