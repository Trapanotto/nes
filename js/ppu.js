// ============================================================================
// PPU - Picture Processing Unit (2C02)
// ============================================================================
// The PPU is clocked one dot at a time: run(n) calls dot() n times, and every
// dot does exactly the work the 2C02 does in it (NESdev "PPU rendering"):
//  - background: nametable fetch at dot 1 of each 8-dot group, attribute at
//    3, pattern low at 5, pattern high at 7 (the tile row then enters bgLine,
//    the equivalent of the shift registers: it is shown 16 dots later, fine X
//    applied per pixel), coarse X increment at 0; Y increment at 256, copyX
//    at 257, copyY at 280-304 of the pre-render line; the two unused
//    nametable fetches at 337 and 339;
//  - one pixel per dot (1-256) from bgLine, the line's sprite buffer and the
//    palette, including sprite 0 hit;
//  - sprites: secondary OAM clear (1-64), the evaluation state machine
//    (65-256: read on odd dots, write / decide on even dots, OAMADDR as the
//    counter, overflow search with the hardware's diagonal bug) and the
//    fetches of slot k at 257+8k (two unused nametable fetches, pattern low
//    at 261+8k, high at 263+8k);
//  - vblank flag, NMI edge, odd-frame skip.
// Address line A12 follows every fetch (a12Set), so the MMC3 counter clocks
// on real edges; MMC5-style mappers (setExtHook) see every PPU read and
// detect scanlines from the fetch pattern themselves.
// The CPU remains the master clock: NES.syncPPU() clocks the PPU up to the
// CPU cycle of a register access or interrupt poll, so register side effects
// take place between two dots. dotsToNextEvent() tells the CPU by when it
// has to look (NMI, frame end, mapper IRQ).
// Optional: OAM corruption (oamCorruption, see the constructor). The phase
// between the CPU's and the PPU's clock divider is NES.alignment.
// PAL (setRegion('pal')): 312 lines (pre-render line 311), no odd-frame skip,
// red/green emphasis bits swapped; the 16/5 dot ratio lives in NES.dotFor().
const NMI_DELAY_DOTS = 2;       // NMI edge -> latched by the CPU (a $2002 read or NMI disable within this window suppresses it)
const OPEN_BUS_DECAY_DOTS = 3200000;   // ~600 ms of PPU dots
const A12_FILTER_DOTS = 10;            // MMC3 ignores A12 rises after less than ~3 CPU cycles low
const A12_CLOCK_DELAY = 2;             // the mapper sees a rise 2 dots after the address dot (CPU/PPU alignment; calibrated: mmc3_test 4-scanline_timing)
const ODD_SKIP_DOT = 338;              // odd-frame skip decided by the rendering state at this dot
// Palette RAM contents at power-on (values of blargg's console, power_up_palette test)
const POWER_UP_PALETTE = [
    0x09, 0x01, 0x00, 0x01, 0x00, 0x02, 0x02, 0x0D, 0x08, 0x10, 0x08, 0x24, 0x00, 0x00, 0x04, 0x2C,
    0x09, 0x01, 0x34, 0x03, 0x00, 0x04, 0x00, 0x14, 0x08, 0x3A, 0x00, 0x02, 0x00, 0x20, 0x2C, 0x08
];

class PPU {
    constructor(nes) {
        this.nes = nes;

        // Memory (allocated once; reset() clears it)
        this.vram = new Uint8Array(4096);      // nametable RAM (2 KB used, 4 KB for four-screen)
        this.palette = new Uint8Array(32);     // Palette RAM
        this.oam = new Uint8Array(256);        // OAM (sprite memory)
        this.secondaryOam = new Uint8Array(32); // Secondary OAM

        // Sprite data
        this.spritePatterns = new Uint32Array(8);
        this.spritePositions = new Uint8Array(8);
        this.spritePriorities = new Uint8Array(8);
        this.spriteIndexes = new Uint8Array(8);
        // Per-line sprite pixels: 0 = none, else bits 0-1 pixel, 2-3 palette,
        // bit 5 behind-background, bit 6 sprite 0
        this.spriteLine = new Uint8Array(256);
        // Per-line background pixels, 34 fetched tiles x 8: (palette << 2) | pixel,
        // 0 for transparent. Slots 0-1 are prefetched on the previous line.
        this.bgLine = new Uint8Array(34 * 8);
        this.bgLine32 = new Uint32Array(this.bgLine.buffer);   // 4 pixels per element (tile halves, see NIBBLE_SPREAD)

        // Final colours for the 32 palette entries (mirrors, greyscale and
        // colour emphasis resolved)
        this.paletteColors = new Uint32Array(32);
        // Nametable base offset (into vram) for each of the 4 logical nametables
        this.ntBase = new Int32Array(4);
        // --- mapper nametable hook (N163; see setNametableMemory) ---
        this.ntMem = this.vram;     // array the ntBase offsets index (vram itself unless a mapper supplies one)
        this.ntHigh = -1;           // offset in ntMem of separate RAM at $3000-$3FFF (mapper.ntHigh), -1 = mirror of $2000
        this.ntReadOnly = 0;        // bit n: logical nametable n ignores writes (CHR-ROM mapped)

        // Output
        this.frameBuffer = new Uint32Array(256 * 240);

        // Open-bus decay: dotClock of the last refresh with a 1, per bit
        this.openBusTime = new Float64Array(8);

        // Region
        this.pal = false;
        this.preLine = 261;     // pre-render line (NTSC 261, PAL 311)

        // MMC3-style A12 hook (mapper with a12Rise(), or null)
        this.a12Mapper = null;
        this.a12High = false;    // level of PPU A12
        this.a12LowSince = -1e15; // dotClock at which it went low
        this.a12Delay = 0;       // dots until a filtered rise reaches the mapper (0: none pending)

        // OAM corruption (off by default, like the consoles' other analogue
        // effects): switching rendering off while the sprite logic addresses
        // secondary OAM (its clear at dots 1-64, the sprite fetches at 257-320)
        // leaves that row address on the OAM bus; when rendering comes back,
        // the 8 bytes of OAM row 0 overwrite the row with that number.
        this.oamCorruption = false;
        this.corruptRows = new Uint8Array(32);
        this.corruptPending = false;

        // MMC5-style fetch hook (mapper with ntFetch(), or null)
        this.extMapper = null;
        // PPU address bus hook outside rendering (mapper with ppuAddr(), or null; see setAddrHook)
        this.addrMapper = null;

        this.powerOn();
    }

    setA12Hook(mapper) {
        this.a12Mapper = mapper;
        this.a12Delay = 0;
    }

    // Optional mapper fetch hooks (MMC5). A mapper given here must provide:
    //   ntFetch(v, slot, line)  background nametable byte for VRAM address v (slot 0-33 = tile
    //                           position in the line, slots 0-1 are fetched at dots 321-336 of the
    //                           previous line; line = scanline the tile is shown on)
    //   atFetch(v)              palette (0-3) of the tile from the last ntFetch
    //   bgRead(addr)            background pattern byte ($0000-$1FFF, PPUCTRL table bit included)
    //   sprRead(addr)           sprite pattern byte
    //   ntRead(addr) / ntWrite(addr, val)   $2000-$3EFF through $2007
    //   busRead(addr)           every other PPU read (the unused nametable fetches at 337/339 and
    //                           in the sprite slots); the four fetch hooks above count as reads too
    //   lineIrq                 true while the mapper wants the CPU synced at dot 3 of every line
    //                           (the read at which it detects a scanline; IRQ armed)
    setExtHook(mapper) {
        this.extMapper = mapper;
    }

    // Optional PPU address bus hook (mapper 96, whose CHR latch watches the address lines):
    // mapper.ppuAddr(addr) gets the 14-bit address the PPU puts on its bus outside the
    // rendering fetches: v after a $2006 write, the address of a $2007 access and v after its
    // increment, v when rendering is switched off on a rendering line and at the start of vblank
    // (dot 1 of line 241). Not called while a rendering line is fetching (the fetch hooks of
    // setExtHook see those addresses). Register accesses only - nothing on the dot path.
    setAddrHook(mapper) {
        this.addrMapper = mapper;
    }

    addrBus(addr) {
        if (!this.renderingLine()) this.addrMapper.ppuAddr(addr & 0x3FFF);
    }

    // ---- mapper nametable hook (optional; N163 CHR-ROM nametables) ----
    // mem = null: plain CIRAM (this.vram, 4 KB) - the default for every mapper.
    // mem = Uint8Array supplied by the mapper (mapper.ntMem): its first 4 KB
    // become the CIRAM (this.vram is a view of them, so savestates and power-on
    // clearing are unchanged), the rest is mapper memory (e.g. CHR ROM).  While
    // mapper.mirroring === 5 the four nametable offsets into mem come from
    // mapper.ntMap[0..3] (multiples of $400) and mapper.ntReadOnly (bit n set:
    // writes to nametable n are ignored).  The mapper calls nametablesChanged()
    // after changing ntMap / ntReadOnly.  Other mirroring values work as usual.
    // Optional mapper.ntHigh (with mirroring 5): offset into mem of 4 KB of RAM
    // of its own at $3000-$3FFF instead of the mirror of $2000-$2EFF (mappers
    // 30, 111).  Only $2007 reaches it, rendering never fetches there; writes
    // to $3F00-$3FFF go to the palette only, reads there buffer the RAM byte.
    setNametableMemory(mem) {
        this.vram = mem ? mem.subarray(0, 4096) : new Uint8Array(4096);
        this.ntMem = mem || this.vram;
        this.nametablesChanged();
    }

    nametablesChanged() { this.mirrorMode = -1; }

    // Power-on state. Palette RAM gets the values of a real console (the
    // table from blargg's power_up_palette test); VRAM and OAM are cleared.
    powerOn() {
        this.cycle = 0;
        this.scanline = 0;
        this.frame = 0;
        this.dotClock = 0;      // dots executed since power-on (absolute PPU clock)

        this.vram.fill(0);
        for (let i = 0; i < 32; i++) this.palette[i] = POWER_UP_PALETTE[i];
        this.oam.fill(0);
        this.secondaryOam.fill(0);

        this.v = 0;         // Current VRAM address (15 bits)
        this.oamAddr = 0;   // $2003
        this.status = 0;    // $2002 bits 5 (overflow) and 6 (sprite 0 hit); bit 7 is nmiOccurred
        this.nmiOccurred = false;   // vblank flag ($2002 bit 7)
        this.openBus = 0;      // PPU I/O data latch ("decay register")
        this.openBusTime.fill(-1e15);

        // Fetch latches
        this.ntByte = 0;
        this.atByte = 0;
        this.tileLo = 0;
        this.bgLine.fill(0);

        // Sprite data
        this.spriteCount = 0;
        this.spritePatterns.fill(0);
        this.spritePositions.fill(0);
        this.spritePriorities.fill(0);
        this.spriteIndexes.fill(0);
        this.spriteLine.fill(0);
        // Sprite evaluation state (dots 65-256)
        this.oamLatch = 0xFF;       // OAM data bus
        this.secAddr = 0;           // secondary OAM write position (>= 32: full)
        this.evalH = 0;             // sprite counter n (OAMADDR bits 2-7)
        this.evalL = 0;             // byte counter m (OAMADDR bits 0-1)
        this.evalInRange = false;
        this.evalDone = true;
        this.ovfCount = 0;
        this.sprite0Next = false;   // sprite 0 found for the next line
        this.spriteLineDirty = true;
        this.spriteLineEmpty = true;
        this.sprite0Hit = false;
        this.sprite0Present = false;

        this.frameBuffer.fill(0);
        this.frameReady = false;
        this.vblSuppress = false;   // $2002 read on the dot the flag would be set
        this.lastDataRead = -100;   // dotClock of the last $2007 read
        this.lastDataValue = 0;
        this.oddSkip = false;
        this.a12High = false;
        this.a12LowSince = -1e15;
        this.a12Delay = 0;

        this.reset();
    }

    // Reset button (NESdev "PPU power up state"): PPUCTRL, PPUMASK, the
    // scroll (t / fine X), the write toggle, the read buffer and the odd-frame
    // flag are cleared; OAMADDR, v, the status flags, VRAM, OAM and palette
    // keep their contents. The dot counter keeps running.
    reset() {
        this.ctrl = 0;      // $2000
        this.mask = 0;      // $2001
        this.t = 0;         // Temporary VRAM address (15 bits)
        this.x = 0;         // Fine X scroll (3 bits)
        this.w = 0;         // Write toggle (1 bit)
        this.f = 0;         // Even/odd frame flag
        this.dataBuffer = 0;   // PPUDATA read buffer

        this.nmiOutput = false;     // $2000 bit 7
        this.nmiPrevious = false;
        this.nmiDelay = 0;

        this.mirrorMode = -1;
        this.updatePaletteColors();
    }

    // 'ntsc': 262 lines, odd-frame dot skip. 'pal': 312 lines (vblank from
    // line 241 to the pre-render line 311), no skipped dot, emphasis bits
    // for red and green swapped.
    setRegion(region) {
        this.pal = region === 'pal';
        this.preLine = this.pal ? 311 : 261;
        if (this.scanline > this.preLine) { this.scanline = this.preLine; this.cycle = 0; }
        this.updatePaletteColors();
    }

    // Open bus ("decay register"): a bit reads back as 0 once it has not been
    // refreshed with a 1 for about 600 ms.
    openBusDecay() {
        const ob = this.openBus;
        if (ob === 0) return 0;
        const limit = this.dotClock - OPEN_BUS_DECAY_DOTS;
        let v = ob;
        for (let b = 0; b < 8; b++) {
            if (((ob >> b) & 1) && this.openBusTime[b] < limit) v &= ~(1 << b);
        }
        this.openBus = v;
        return v;
    }

    // Refresh the bits in `mask` with the bits of `val`.
    openBusSet(val, mask) {
        const now = this.dotClock;
        for (let b = 0; b < 8; b++) {
            if (((mask & val) >> b) & 1) this.openBusTime[b] = now;
        }
        this.openBus = (this.openBus & ~mask) | (val & mask);
    }

    // CPU write to a PPU register (also the OAM DMA writes to $2004)
    openBusWrite(val) {
        this.openBusSet(val, 0xFF);
    }

    // ------------------------------------------------------------------
    // Nametable mirroring
    // ------------------------------------------------------------------
    updateMirroring() {
        const mapper = this.nes.mapper;
        const m = mapper ? mapper.mirroring : 0;
        const nt = this.ntBase;
        this.ntReadOnly = 0;
        this.ntHigh = -1;
        switch (m) {
            case 5: {                                                               // mapper-defined (see setNametableMemory)
                const map = mapper.ntMap;
                nt[0] = map[0]; nt[1] = map[1]; nt[2] = map[2]; nt[3] = map[3];
                this.ntReadOnly = mapper.ntReadOnly | 0;
                if (mapper.ntHigh > 0) this.ntHigh = mapper.ntHigh;
                break;
            }
            case 0: nt[0] = 0; nt[1] = 0; nt[2] = 0x400; nt[3] = 0x400; break;      // horizontal
            case 2: nt[0] = 0; nt[1] = 0; nt[2] = 0; nt[3] = 0; break;              // single lower
            case 3: nt[0] = 0x400; nt[1] = 0x400; nt[2] = 0x400; nt[3] = 0x400; break; // single upper
            case 4: nt[0] = 0; nt[1] = 0x400; nt[2] = 0x800; nt[3] = 0xC00; break;  // four-screen
            default: nt[0] = 0; nt[1] = 0x400; nt[2] = 0; nt[3] = 0x400; break;     // vertical
        }
        this.mirrorMode = m;
    }

    // Maps $2000-$3EFF to an offset into vram
    mirrorAddress(addr) {
        if (this.nes.mapper.mirroring !== this.mirrorMode) this.updateMirroring();
        if (this.ntHigh >= 0 && (addr & 0x1000) !== 0) return this.ntHigh + (addr & 0xFFF);
        return this.ntBase[(addr >> 10) & 3] | (addr & 0x3FF);
    }

    // ------------------------------------------------------------------
    // Palette
    // ------------------------------------------------------------------
    colorFor(val) {
        const m = this.mask;
        let e = (m >> 5) & 7;
        if (this.pal) e = (e & 4) | ((e & 1) << 1) | ((e >> 1) & 1);   // PAL: bit 5 = green, bit 6 = red
        return PALETTE_ABGR_EMPH[(e << 6) | (val & ((m & 1) ? 0x30 : 0x3F))];
    }

    updatePaletteColors() {
        const pc = this.paletteColors, pal = this.palette;
        for (let i = 0; i < 32; i++) {
            const a = (i & 0x13) === 0x10 ? i - 16 : i;
            pc[i] = this.colorFor(pal[a]);
        }
    }

    readPalette(addr) {
        addr &= 0x1F;
        if (addr >= 16 && (addr & 3) === 0) addr -= 16;
        const val = this.palette[addr];
        return (this.mask & 1) ? (val & 0x30) : val;
    }

    writePalette(addr, val) {
        addr &= 0x1F;
        if (addr >= 16 && (addr & 3) === 0) addr -= 16;
        val &= 0x3F;
        this.palette[addr] = val;
        const c = this.colorFor(val);
        this.paletteColors[addr] = c;
        if ((addr & 3) === 0) this.paletteColors[addr | 16] = c;
    }

    // ------------------------------------------------------------------
    // CPU-visible registers
    // ------------------------------------------------------------------
    readRegister(addr) {
        switch (addr) {
            case 0x2002: { // PPUSTATUS
                let result = (this.status & 0x60) | (this.openBusDecay() & 0x1F);
                if (this.nmiOccurred) result |= 0x80;
                // Reading on the dot the flag gets set: reads 0, flag and NMI suppressed
                if (this.scanline === 241 && this.cycle === 1) this.vblSuppress = true;
                this.nmiOccurred = false;
                this.nmiChange(0);
                this.w = 0;
                this.openBusSet(result, 0xE0);
                return result;
            }

            case 0x2004: { // OAMDATA
                let val;
                if ((this.mask & 0x18) !== 0 && (this.scanline < 240 || this.scanline === this.preLine)) {
                    val = this.oamBus();    // rendering: the sprite logic drives the OAM bus
                } else {
                    val = this.oam[this.oamAddr];
                    if ((this.oamAddr & 3) === 2) val &= 0xE3; // unimplemented attribute bits
                }
                this.openBusSet(val, 0xFF);
                return val;
            }

            case 0x2007: { // PPUDATA
                // A second read on the very next CPU cycle (indexed dummy read
                // + real read) comes before the PPU has completed the first
                // one's VRAM fetch: it is ignored and sees the same value.
                if (this.dotClock - this.lastDataRead < 5) return this.lastDataValue;
                this.lastDataRead = this.dotClock;
                const v = this.v & 0x3FFF;
                let value;
                if (this.a12Mapper) this.a12Cpu(v);
                if (this.addrMapper !== null) this.addrBus(v);
                if (v < 0x3F00) {
                    value = this.dataBuffer;
                    this.dataBuffer = this.ppuRead(v);
                } else {
                    // Palette reads are immediate; the buffer gets the nametable byte underneath
                    value = (this.readPalette(v) & 0x3F) | (this.openBusDecay() & 0xC0);
                    this.dataBuffer = this.extMapper !== null ? this.ppuRead(v - 0x1000) : this.ntMem[this.mirrorAddress(v)];
                }
                this.dataIncrement();
                if (this.a12Mapper) this.a12Cpu(this.v);
                if (this.addrMapper !== null) this.addrBus(this.v);
                this.openBusSet(value, v < 0x3F00 ? 0xFF : 0x3F);
                this.lastDataValue = value;
                return value;
            }

            default: // write-only registers
                return this.openBusDecay();
        }
    }

    writeRegister(addr, val) {
        this.openBusWrite(val);
        switch (addr) {
            case 0x2000: // PPUCTRL
                this.ctrl = val;
                this.nmiOutput = (val & 0x80) !== 0;
                // Enabling NMI during vblank: NMI after the next instruction
                this.nmiChange(NMI_DELAY_DOTS);
                this.t = (this.t & 0xF3FF) | ((val & 0x03) << 10);
                break;

            case 0x2001: // PPUMASK
                // Rendering switched off on a rendering line: the address bus shows v again
                {
                    const old = this.mask;
                    const wasRendering = this.renderingLine();
                    this.mask = val;
                    if ((old ^ val) & 0xE1) this.updatePaletteColors();
                    if (this.a12Mapper !== null && wasRendering && (val & 0x18) === 0) this.a12Cpu(this.v);
                    if (this.addrMapper !== null && wasRendering && (val & 0x18) === 0) this.addrBus(this.v);
                    if (this.oamCorruption) this.oamCorruptionCheck(old, val);
                }
                break;

            case 0x2003: // OAMADDR
                this.oamAddr = val;
                break;

            case 0x2004: // OAMDATA
                if (this.renderingLine()) {
                    // No write while rendering, only a glitchy increment of the sprite counter
                    this.oamAddr = (this.oamAddr + 4) & 0xFF;
                } else {
                    this.oam[this.oamAddr] = val;
                    this.oamAddr = (this.oamAddr + 1) & 0xFF;
                }
                break;

            case 0x2005: // PPUSCROLL
                if (this.w === 0) {
                    this.t = (this.t & 0xFFE0) | (val >> 3);
                    this.x = val & 0x07;
                    this.w = 1;
                } else {
                    this.t = (this.t & 0x8C1F) | ((val & 0x07) << 12) | ((val & 0xF8) << 2);
                    this.w = 0;
                }
                break;

            case 0x2006: // PPUADDR
                if (this.w === 0) {
                    this.t = (this.t & 0x80FF) | ((val & 0x3F) << 8);
                    this.w = 1;
                } else {
                    this.t = (this.t & 0xFF00) | val;
                    this.v = this.t;
                    this.w = 0;
                    if (this.a12Mapper) this.a12Cpu(this.v);
                    if (this.addrMapper !== null) this.addrBus(this.v);
                }
                break;

            case 0x2007: // PPUDATA
                if (this.a12Mapper) this.a12Cpu(this.v);
                if (this.addrMapper !== null) this.addrBus(this.v);
                this.ppuWrite(this.v, val);
                this.dataIncrement();
                if (this.a12Mapper) this.a12Cpu(this.v);
                if (this.addrMapper !== null) this.addrBus(this.v);
                break;
        }
    }

    // v after a $2007 access. Outside rendering: +1 or +32 (PPUCTRL bit 2).
    // While rendering is enabled on a visible or the pre-render line, the
    // carry chains of v are set up for rendering and the access's "load next
    // value" strobe performs a coarse X increment and a Y increment at the
    // same time (with their usual wrapping), whatever PPUCTRL bit 2 says
    // (NESdev "PPU scrolling", $2007 reads and writes). The data access itself
    // stays at the old v (the wiki calls the address of a write during
    // rendering unpredictable; it is not modelled further).
    dataIncrement() {
        let v = this.v;
        if (!this.renderingLine()) {
            this.v = (v + (this.ctrl & 0x04 ? 32 : 1)) & 0x7FFF;
            return;
        }
        // coarse X (bits 0-4, carry into the horizontal nametable bit 10)
        v = (v & 0x001F) === 31 ? (v & ~0x001F) ^ 0x0400 : v + 1;
        // Y (fine Y 12-14, coarse Y 5-9, vertical nametable bit 11)
        if ((v & 0x7000) !== 0x7000) {
            v += 0x1000;
        } else {
            v &= ~0x7000;
            let y = (v & 0x03E0) >> 5;
            if (y === 29) {
                y = 0;
                v ^= 0x0800;
            } else if (y === 31) {
                y = 0;
            } else {
                y++;
            }
            v = (v & ~0x03E0) | (y << 5);
        }
        this.v = v;
    }

    // ------------------------------------------------------------------
    // PPU A12 (MMC3 IRQ clock). The line follows the address of every PPU
    // access: the rendering fetches (a12Set, called at the dot the address
    // appears) and, outside rendering, v ($2006 / $2007 accesses, a12Cpu).
    // A rise is passed to the mapper (a12Rise()) if A12 was low for at least
    // A12_FILTER_DOTS before (the MMC3's M2 filter) - so of the rises of a
    // line only the first one after a longer low phase counts.
    // ------------------------------------------------------------------
    a12Set(high) {
        if (high) {
            if (!this.a12High) {
                this.a12High = true;
                if (this.dotClock - this.a12LowSince >= A12_FILTER_DOTS) this.a12Delay = A12_CLOCK_DELAY;
            }
        } else if (this.a12High) {
            this.a12High = false;
            this.a12LowSince = this.dotClock;
        }
    }

    a12Cpu(addr) {
        if (this.renderingLine()) return;
        if (addr & 0x1000) {
            if (!this.a12High) {
                this.a12High = true;
                if (this.dotClock - this.a12LowSince >= A12_FILTER_DOTS) this.a12Mapper.a12Rise();
            }
        } else if (this.a12High) {
            this.a12High = false;
            this.a12LowSince = this.dotClock;
        }
    }

    renderingLine() {
        return (this.mask & 0x18) !== 0 && (this.scanline < 240 || this.scanline === this.preLine);
    }

    ppuRead(addr) {
        addr &= 0x3FFF;
        if (addr < 0x2000) {
            return this.nes.mapper.ppuRead(addr);
        } else if (addr < 0x3F00) {
            if (this.extMapper !== null) return this.extMapper.ntRead(addr);
            return this.ntMem[this.mirrorAddress(addr)];
        } else {
            return this.readPalette(addr);
        }
    }

    ppuWrite(addr, val) {
        addr &= 0x3FFF;
        if (addr < 0x2000) {
            this.nes.mapper.ppuWrite(addr, val);
        } else if (addr < 0x3F00) {
            if (this.extMapper !== null) { this.extMapper.ntWrite(addr, val); return; }
            const o = this.mirrorAddress(addr);
            if (((this.ntReadOnly >> ((addr >> 10) & 3)) & 1) === 0) this.ntMem[o] = val;
        } else {
            this.writePalette(addr, val);
        }
    }

    // Track the NMI output (vblank flag AND enable). On a rising edge the CPU
    // is signalled after `delay` dots, unless the flag is cleared before.
    nmiChange(delay) {
        const nmi = this.nmiOutput && this.nmiOccurred;
        if (nmi && !this.nmiPrevious) {
            this.nmiDelay = delay;
        }
        this.nmiPrevious = nmi;
    }

    // ------------------------------------------------------------------
    // Timing
    // ------------------------------------------------------------------
    step() {
        this.run(3);
    }

    tick() {
        this.dot();
    }

    // Advance the PPU by n dots. Every dot is clocked in order; dot() is the
    // reference for what one dot does. On visible lines and in vblank, stretches
    // of dots have code of their own, because nothing it depends on (registers,
    // mapper state) can change inside one run() call: with rendering enabled
    // the dots 1-256 (visibleRun) and 257-340 (hblankRun) - the same work per
    // dot as dot() - and the idle dot 0; with rendering disabled the backdrop
    // pixels of dots 1-256 (the line's other dots are empty); the vblank
    // lines, whose dots are empty. The pre-render line and the dots that
    // count down an NMI or A12 delay go through dot().
    run(n) {
        while (n > 0) {
            if (n > 1 && this.nmiDelay === 0 && this.a12Delay === 0) {
                const c = this.cycle, sl = this.scanline;
                if (sl < 240) {
                    if ((this.mask & 0x18) !== 0) {
                        if (c >= 257) {
                            n -= this.hblankRun(c, c + n > 341 ? 341 : c + n, sl);
                            continue;
                        }
                        if (c === 0) {
                            // idle dot
                            this.dotClock++;
                            this.cycle = 1;
                            n--;
                            continue;
                        }
                        if (this.extMapper === null) {
                            n -= this.visibleRun(c, c + n > 257 ? 257 : c + n, sl);
                            continue;
                        }
                    } else {
                        // Rendering disabled: dots 1-256 show the backdrop colour
                        // (or the palette entry v points at), the rest are empty
                        let k = 341 - c;
                        if (k > n) k = n;
                        const v = this.v & 0x3FFF;
                        const color = v >= 0x3F00 ? this.paletteColors[v & 0x1F] : this.paletteColors[0];
                        const x0 = c < 1 ? 0 : c - 1, x1 = c + k < 257 ? c + k - 1 : 256;
                        if (x0 < x1) this.frameBuffer.fill(color, sl * 256 + x0, sl * 256 + x1);
                        n -= k;
                        this.dotClock += k;
                        if (c + k === 341) { this.cycle = 0; this.scanline = sl + 1; } else this.cycle = c + k;
                        continue;
                    }
                } else if (sl < this.preLine && (sl !== 241 || c > 1)) {
                    // Post-render line and vblank: empty dots up to the end of the line
                    let k = 341 - c;
                    if (k > n) k = n;
                    n -= k;
                    this.dotClock += k;
                    if (c + k === 341) { this.cycle = 0; this.scanline = sl + 1; } else this.cycle = c + k;
                    continue;
                }
            }
            this.dot();
            n--;
        }
    }

    // Dots [c0, c1) within 257-340 of visible line sl, rendering enabled:
    // copyX and the sprite setup at 257, the sprite fetches, the next line's
    // first two tiles, the two unused nametable fetches - as renderDot() does
    // them. In 257-320 every dot sets OAMADDR to 0 (done once here: nothing
    // reads it within the stretch) and only the odd dots fetch (spriteDot()
    // does nothing on even ones). Stops early after a dot that raised A12.
    // Returns the number of dots clocked.
    hblankRun(c0, c1, sl) {
        const ext = this.extMapper;
        const a12 = this.a12Mapper !== null;
        const clock0 = this.dotClock - c0;
        let d = c0;
        if (d <= 320) {
            if (d === 257) {
                this.v = (this.v & 0xFBE0) | (this.t & 0x041F); // copyX
                // The sprites found by the evaluation are the next line's
                let n = (this.secAddr + 3) >> 2;
                if (n > 8) n = 8;
                this.spriteCount = n;
                this.sprite0Present = this.sprite0Next;
                for (let k = 0; k < n; k++) this.spritePatterns[k] = 0;
                this.spriteLineDirty = true;
            }
            this.oamAddr = 0;
            const e = c1 < 321 ? c1 : 321;
            if ((d & 1) === 0) d++;
            for (; d < e; d += 2) {
                this.dotClock = clock0 + d;
                this.spriteDot(d, sl);
                if (this.a12Delay !== 0) break;
            }
            if (d < e) c1 = d + 1;      // A12 rose: that dot is the last
            d = e < c1 ? e : c1;
        }
        for (; d < c1; d++) {
            this.dotClock = clock0 + d;
            if (d <= 336) {
                if (ext === null) this.bgDot(d); else this.bgDotExt(d, sl);
            } else if (d === 337 || d === 339) {
                if (a12) this.a12Set(false);
                if (ext !== null) ext.busRead(0x2000 | (this.v & 0x0FFF));
            }
            if (this.a12Delay !== 0) { d++; break; }
        }
        this.dotClock = clock0 + d;
        if (d === 341) { this.cycle = 0; this.scanline = sl + 1; } else this.cycle = d;
        return d - c0;
    }

    // Dots [c0, c1) within 1-256 of visible line sl, rendering enabled, no
    // fetch-hook mapper: per dot the background fetch, the pixel and the sprite
    // evaluation step, exactly as dot() / renderDot() do them. Stops early
    // after a dot that raised A12 (the clock delay then counts in dot()).
    // Returns the number of dots clocked.
    visibleRun(c0, c1, sl) {
        const mapper = this.nes.mapper;
        if (mapper.mirroring !== this.mirrorMode) this.updateMirroring();
        const a12 = this.a12Mapper !== null;
        const ntMem = this.ntMem, nt = this.ntBase, bgLine = this.bgLine, bgLine32 = this.bgLine32;
        const fb = this.frameBuffer, pc = this.paletteColors, oam = this.oam, sec = this.secondaryOam;
        const mask = this.mask, fx = this.x;
        const bgTable = (this.ctrl & 0x10) << 8;
        // A mapper with the plain banked ppuRead (no side effects): read CHR
        // directly. A tile's 16 bytes never cross a 1 KB bank.
        const chrDirect = mapper.ppuRead === Mapper.prototype.ppuRead;
        const chrMap = mapper.chrMap, chrData = mapper.chrData;
        const evalH = (this.ctrl & 0x20) ? 16 : 8;      // sprite height
        const bgStart = (mask & 0x08) ? ((mask & 0x02) ? 0 : 8) : 256;
        let spStart = (mask & 0x10) ? ((mask & 0x04) ? 0 : 8) : 256;
        if (spStart < 256) {
            if (this.spriteLineDirty) this.buildSpriteLine();
            if (this.spriteLineEmpty) spStart = 256;    // no sprite pixel on this line
        }
        const spLine = this.spriteLine;
        const base = sl * 256 - 1;
        const clock0 = this.dotClock - c0;
        let v = this.v;
        let ntByte = this.ntByte, atByte = this.atByte, tileLo = this.tileLo;
        // Sprite evaluation state in locals; written back around evalDot()
        // (dot 65, sprites in range, secondary OAM full) and after the loop.
        let oamAddr = this.oamAddr, oamLatch = this.oamLatch;
        let evH = this.evalH, evL = this.evalL, secAddr = this.secAddr, evalDone = this.evalDone;
        let hit = 0;            // sprite 0 hit on this stretch
        let d = c0;
        for (; d < c1; d++) {
            // background fetch
            switch (d & 7) {
                case 1:
                    if (a12) { this.dotClock = clock0 + d; this.a12Set(false); }
                    ntByte = ntMem[nt[(v >> 10) & 3] | (v & 0x3FF)];
                    break;
                case 3: {
                    let at = ntMem[nt[(v >> 10) & 3] | 0x3C0 | ((v >> 4) & 0x38) | ((v >> 2) & 0x07)];
                    if (v & 0x40) at >>= 4;
                    if (v & 2) at >>= 2;
                    atByte = at & 3;
                    break;
                }
                case 5:
                    if (a12) { this.dotClock = clock0 + d; this.a12Set(bgTable !== 0); }
                    if (chrDirect) {
                        const ta = bgTable + (ntByte << 4) + ((v >> 12) & 7);
                        tileLo = chrData[chrMap[ta >> 10] + (ta & 0x3FF)];
                    } else tileLo = mapper.ppuRead(bgTable + (ntByte << 4) + ((v >> 12) & 7));
                    break;
                case 7: {
                    let tileHi;
                    if (chrDirect) {
                        const ta = bgTable + (ntByte << 4) + ((v >> 12) & 7);
                        tileHi = chrData[chrMap[ta >> 10] + (ta & 0x3FF) + 8];
                    } else tileHi = mapper.ppuRead(bgTable + (ntByte << 4) + ((v >> 12) & 7) + 8);
                    const p = ((d + 15) & ~7) >> 2;
                    const a = atByte << 2;
                    let l = NIBBLE_SPREAD[tileLo >> 4], h = NIBBLE_SPREAD[tileHi >> 4];
                    bgLine32[p] = l | (h << 1) | (l | h) * a;
                    l = NIBBLE_SPREAD[tileLo & 15]; h = NIBBLE_SPREAD[tileHi & 15];
                    bgLine32[p + 1] = l | (h << 1) | (l | h) * a;
                    break;
                }
                case 0:
                    v = (v & 0x001F) === 31 ? (v & ~0x001F) ^ 0x0400 : v + 1;
                    break;
            }

            // pixel
            const x = d - 1;
            const b = x >= bgStart ? bgLine[x + fx] : 0;
            const sp = x >= spStart ? spLine[x] : 0;
            if (sp === 0) {
                fb[base + d] = pc[b];
            } else if (b === 0) {
                fb[base + d] = pc[16 | (sp & 0x0F)];
            } else {
                if ((sp & 0x40) !== 0 && x !== 255) hit = 0x40;
                fb[base + d] = (sp & 0x20) ? pc[b] : pc[16 | (sp & 0x0F)];
            }

            // sprite evaluation
            if (d > 65) {
                if (d & 1) {
                    oamLatch = oam[oamAddr];
                } else if (evalDone) {
                    // all sprites seen: the counter runs on
                    evH = (evH + 1) & 0x3F;
                    if (secAddr >= 0x20) oamLatch = sec[secAddr & 0x1F];
                    oamAddr = (evH << 2) | (evL & 3);
                } else {
                    const row = sl - oamLatch;
                    if ((row < 0 || row >= evalH) && secAddr < 0x20 && !this.evalInRange) {
                        // Y not in range: next sprite
                        sec[secAddr] = oamLatch;
                        evH = (evH + 1) & 0x3F;
                        if (evH === 0) evalDone = true;
                        oamAddr = (evH << 2) | (evL & 3);
                    } else {
                        this.oamAddr = oamAddr; this.oamLatch = oamLatch;
                        this.evalH = evH; this.evalL = evL; this.secAddr = secAddr; this.evalDone = evalDone;
                        this.evalDot(d, sl);
                        oamAddr = this.oamAddr; oamLatch = this.oamLatch;
                        evH = this.evalH; evL = this.evalL; secAddr = this.secAddr; evalDone = this.evalDone;
                    }
                }
            } else if (d === 65) {
                this.oamAddr = oamAddr; this.oamLatch = oamLatch;
                this.evalDot(d, sl);
                oamAddr = this.oamAddr; oamLatch = this.oamLatch;
                evH = this.evalH; evL = this.evalL; secAddr = this.secAddr; evalDone = this.evalDone;
            } else if ((d & 1) === 0) {
                sec[(d - 1) >> 1] = 0xFF;
            }

            // only the pattern fetch at dot 8k+5 can raise A12
            if (a12 && (d & 7) === 5 && this.a12Delay !== 0) { d++; break; }
        }
        this.oamAddr = oamAddr; this.oamLatch = oamLatch;
        this.evalH = evH; this.evalL = evL; this.secAddr = secAddr; this.evalDone = evalDone;
        this.status |= hit;
        if (d === 257) {
            // incrementY (dot 256)
            if ((v & 0x7000) !== 0x7000) {
                v += 0x1000;
            } else {
                v &= ~0x7000;
                let y = (v & 0x03E0) >> 5;
                if (y === 29) {
                    y = 0;
                    v ^= 0x0800;
                } else if (y === 31) {
                    y = 0;
                } else {
                    y++;
                }
                v = (v & ~0x03E0) | (y << 5);
            }
        }
        this.v = v;
        this.ntByte = ntByte; this.atByte = atByte; this.tileLo = tileLo;
        this.cycle = d;
        this.dotClock = clock0 + d;
        return d - c0;
    }

    // One dot.
    dot() {
        if (this.nmiDelay > 0 && --this.nmiDelay === 0 && this.nmiOutput && this.nmiOccurred) {
            this.nes.cpu.triggerNMI();
        }
        if (this.a12Delay > 0 && --this.a12Delay === 0 && this.a12Mapper !== null) this.a12Mapper.a12Rise();

        const c = this.cycle;
        const sl = this.scanline;

        if (sl < 240) {
            if ((this.mask & 0x18) !== 0) this.renderDot(c, sl, true);
            else if (c >= 1 && c <= 256) {
                // Rendering disabled: the backdrop colour (or the palette entry v points at)
                const v = this.v & 0x3FFF;
                this.frameBuffer[sl * 256 + c - 1] = v >= 0x3F00 ? this.paletteColors[v & 0x1F] : this.paletteColors[0];
            }
        } else if (sl === this.preLine) {
            if (c === 1) {
                this.nmiOccurred = false;
                this.nmiChange(0);
                this.status &= ~0x60; // Clear sprite 0 hit + sprite overflow
                this.sprite0Hit = false;
            }
            if ((this.mask & 0x18) !== 0) {
                this.renderDot(c, sl, false);
                if (c >= 280 && c <= 304) this.v = (this.v & 0x841F) | (this.t & 0x7BE0); // copyY
                // Odd frame: the last dot of the pre-render line is skipped if
                // rendering is enabled at ODD_SKIP_DOT (NTSC only)
                if (c === ODD_SKIP_DOT && this.f === 1 && !this.pal) this.oddSkip = true;
            }
        } else if (sl === 241 && c === 1) {
            // VBlank
            if (!this.vblSuppress) {
                this.nmiOccurred = true;
                this.nmiChange(NMI_DELAY_DOTS);
            }
            this.vblSuppress = false;
            this.frameReady = true;
            if (this.addrMapper !== null) this.addrMapper.ppuAddr(this.v & 0x3FFF);   // the bus shows v again
        }

        this.dotClock++;
        if (c >= 340 || (c === 339 && this.oddSkip)) {
            this.cycle = 0;
            this.oddSkip = false;
            if (++this.scanline > this.preLine) {
                this.scanline = 0;
                this.frame++;
                this.f ^= 1;
            }
        } else {
            this.cycle = c + 1;
        }
    }

    // Number of dots to run until the next dot whose effect the CPU must see
    // without touching a PPU register (NMI edge/trigger, vblank / frame end,
    // mapper A12 rise, MMC5 scanline). May err on the early side, never late.
    dotsToNextEvent() {
        if (this.nmiDelay > 0) return this.nmiDelay;
        const pre = this.preLine;
        const FRAME = (pre + 1) * 341 - 1;      // one dot short: the odd frame may skip one
        const sl = this.scanline, c = this.cycle;
        const pos = sl * 341 + c;
        let d = 241 * 341 + 1 - pos;           // vblank flag set at (241, 1)
        if (d < 0) d += FRAME;
        const render = sl < 240 || sl === pre;
        if (this.a12Mapper !== null) {
            if (this.a12Delay > 0) {
                if (this.a12Delay - 1 < d) d = this.a12Delay - 1;
            } else if ((this.mask & 0x18) !== 0) {
                // Next dot at which a fetch can raise A12 after a long enough low phase
                const ctrl = this.ctrl;
                const bg = (ctrl & 0x10) !== 0;
                const spr = (ctrl & 0x28) !== 0;           // sprites at $1000, or 8x16 (table per sprite)
                let t = -1;
                if (render) {
                    let a = -1;
                    if (bg && c <= 5) a = 5;
                    else if (spr && c <= 317) a = c <= 261 ? 261 : (ctrl & 0x20) ? ((c + 2) & ~7) + 5 : -1;
                    if (a < 0 && bg && c <= 325) a = 325;
                    if (a >= 0) t = a + A12_CLOCK_DELAY - c;
                }
                if (t < 0) {
                    const a = bg ? 5 : spr ? 261 : -1;
                    if (a >= 0) {
                        const line = sl < 239 ? sl + 1 : sl === pre ? 0 : pre;
                        let start = line * 341 - pos - 1;
                        if (start < 0) start += FRAME;
                        t = start + a + A12_CLOCK_DELAY;
                    }
                }
                if (t >= 0 && t < d) d = t;
            }
        }
        if (this.extMapper !== null && this.extMapper.lineIrq && (this.mask & 0x18) !== 0) {
            // MMC5 scanline detection: the attribute fetch at dot 3 of lines 0-239
            let t;
            if (sl < 240 && c <= 3) t = 3 - c;
            else {
                const line = sl < 239 ? sl + 1 : 0;
                let start = line * 341 - pos - 1;
                if (start < 0) start += FRAME;
                t = start + 3;
            }
            if (t < d) d = t;
        }
        return d + 1;
    }

    // One dot of a rendering line (0-239 or pre-render) with rendering enabled.
    renderDot(c, sl, visible) {
        if (c >= 1 && c <= 256) {
            if (this.extMapper === null) this.bgDot(c); else this.bgDotExt(c, sl);
            if (visible) {
                this.pixelDot(c - 1, sl);
                if (c > 64) this.evalDot(c, sl);
                else if ((c & 1) === 0) this.secondaryOam[(c - 1) >> 1] = 0xFF;   // secondary OAM clear
            }
            if (c === 256) {
                // incrementY
                let v = this.v;
                if ((v & 0x7000) !== 0x7000) {
                    v += 0x1000;
                } else {
                    v &= ~0x7000;
                    let y = (v & 0x03E0) >> 5;
                    if (y === 29) {
                        y = 0;
                        v ^= 0x0800;
                    } else if (y === 31) {
                        y = 0;
                    } else {
                        y++;
                    }
                    v = (v & ~0x03E0) | (y << 5);
                }
                this.v = v;
            }
        } else if (c >= 321) {
            if (c <= 336) {
                if (this.extMapper === null) this.bgDot(c); else this.bgDotExt(c, sl);
            } else if (c === 337 || c === 339) {
                // Two unused nametable fetches
                if (this.a12Mapper !== null) this.a12Set(false);
                if (this.extMapper !== null) this.extMapper.busRead(0x2000 | (this.v & 0x0FFF));
            }
        } else if (c >= 257) {
            if (c === 257) {
                this.v = (this.v & 0xFBE0) | (this.t & 0x041F); // copyX
                // The sprites found by the evaluation are the next line's
                if (visible) {
                    let n = (this.secAddr + 3) >> 2;
                    if (n > 8) n = 8;
                    this.spriteCount = n;
                    this.sprite0Present = this.sprite0Next;
                    for (let k = 0; k < n; k++) this.spritePatterns[k] = 0;
                } else {
                    this.spriteCount = 0;
                }
                this.spriteLineDirty = true;
            }
            this.oamAddr = 0;
            this.spriteDot(c, sl);
        }
    }

    // Background fetch dot (1-256, 321-336)
    bgDot(c) {
        const v = this.v;
        switch (c & 7) {
            case 1:
                if (this.nes.mapper.mirroring !== this.mirrorMode) this.updateMirroring();
                if (this.a12Mapper !== null) this.a12Set(false);
                this.ntByte = this.ntMem[this.ntBase[(v >> 10) & 3] | (v & 0x3FF)];
                break;
            case 3: {
                if (this.nes.mapper.mirroring !== this.mirrorMode) this.updateMirroring();
                let at = this.ntMem[this.ntBase[(v >> 10) & 3] | 0x3C0 | ((v >> 4) & 0x38) | ((v >> 2) & 0x07)];
                if (v & 0x40) at >>= 4;
                if (v & 2) at >>= 2;
                this.atByte = at & 3;
                break;
            }
            case 5:
                if (this.a12Mapper !== null) this.a12Set((this.ctrl & 0x10) !== 0);
                this.tileLo = this.nes.mapper.ppuRead(((this.ctrl & 0x10) << 8) + (this.ntByte << 4) + ((v >> 12) & 7));
                break;
            case 7: {
                const tileHi = this.nes.mapper.ppuRead(((this.ctrl & 0x10) << 8) + (this.ntByte << 4) + ((v >> 12) & 7) + 8);
                this.loadTile(c, tileHi);
                break;
            }
            case 0:
                // incrementX
                this.v = (v & 0x001F) === 31 ? (v & ~0x001F) ^ 0x0400 : v + 1;
                break;
        }
    }

    // The same for a mapper with fetch hooks (setExtHook): nametable, attribute
    // and pattern fetches go through the mapper, which also gets the tile position
    // (vertical split).
    bgDotExt(c, sl) {
        const v = this.v;
        const m = this.extMapper;
        switch (c & 7) {
            case 1: {
                const slot = c < 321 ? (c + 15) >> 3 : (c - 321) >> 3;
                this.ntByte = m.ntFetch(v, slot, c < 321 ? sl : sl === this.preLine ? 0 : sl + 1);
                break;
            }
            case 3:
                this.atByte = m.atFetch(v);
                break;
            case 5:
                this.tileLo = m.bgRead(((this.ctrl & 0x10) << 8) + (this.ntByte << 4) + ((v >> 12) & 7));
                break;
            case 7:
                this.loadTile(c, m.bgRead(((this.ctrl & 0x10) << 8) + (this.ntByte << 4) + ((v >> 12) & 7) + 8));
                break;
            case 0:
                this.v = (v & 0x001F) === 31 ? (v & ~0x001F) ^ 0x0400 : v + 1;
                break;
        }
    }

    // The tile row fetched in the 8-dot group ending after dot c enters its
    // slot of bgLine (the two tiles prefetched at 321-336 come first).
    loadTile(c, tileHi) {
        const bgLine32 = this.bgLine32, tileLo = this.tileLo;
        const p = (c < 321 ? ((c + 15) & ~7) : (c - 321) & ~7) >> 2;
        const a = this.atByte << 2;
        let l = NIBBLE_SPREAD[tileLo >> 4], h = NIBBLE_SPREAD[tileHi >> 4];
        bgLine32[p] = l | (h << 1) | (l | h) * a;
        l = NIBBLE_SPREAD[tileLo & 15]; h = NIBBLE_SPREAD[tileHi & 15];
        bgLine32[p + 1] = l | (h << 1) | (l | h) * a;
    }

    // Pixel x of visible line sl (dot x + 1).
    pixelDot(x, sl) {
        const mask = this.mask;
        const pc = this.paletteColors;
        const b = ((mask & 0x08) !== 0 && (x >= 8 || (mask & 0x02) !== 0)) ? this.bgLine[x + this.x] : 0;
        let s = 0;
        if ((mask & 0x10) !== 0 && (x >= 8 || (mask & 0x04) !== 0)) {
            if (this.spriteLineDirty) this.buildSpriteLine();
            s = this.spriteLine[x];
        }
        let color;
        if (s === 0) {
            color = pc[b];
        } else if (b === 0) {
            color = pc[16 | (s & 0x0F)];
        } else {
            // Sprite 0 hit (never at x = 255)
            if ((s & 0x40) !== 0 && x !== 255) this.status |= 0x40;
            color = (s & 0x20) ? pc[b] : pc[16 | (s & 0x0F)];
        }
        this.frameBuffer[sl * 256 + x] = color;
    }

    // The line's sprite pixels from the patterns fetched on the line before
    // (the equivalent of the eight X counters and shift registers).
    buildSpriteLine() {
        const line = this.spriteLine;
        line.fill(0);
        let any = 0;
        for (let i = this.spriteCount - 1; i >= 0; i--) {
            const pattern = this.spritePatterns[i];
            const pos = this.spritePositions[i];
            let attr = (((pattern >> 24) & 3) << 2) | (this.spritePriorities[i] << 5);
            if (i === 0 && this.sprite0Present) attr |= 0x40;
            for (let k = 0; k < 8; k++) {
                const x = pos + k;
                if (x > 255) break;
                const o = 7 - k;
                const p = ((pattern >> o) & 1) | (((pattern >> (o + 8)) & 1) << 1);
                if (p !== 0) { line[x] = p | attr; any = 1; }
            }
        }
        this.spriteLineEmpty = any === 0;
        this.spriteLineDirty = false;
    }

    // Sprite evaluation, dots 65-256 of a visible line (NESdev "PPU sprite
    // evaluation"). Odd dots read OAM[OAMADDR] onto the OAM bus; even dots
    // write the byte to secondary OAM and decide:
    //  - Y not in range: next sprite (2 dots per sprite);
    //  - in range: copy the remaining 3 bytes (8 dots per sprite);
    //  - secondary OAM full: writes turn into reads, and the search for a 9th
    //    sprite increments the byte counter along with the sprite counter (the
    //    hardware bug: bytes other than Y get compared). A match sets the
    //    overflow flag;
    //  - all 64 sprites seen: the sprite counter keeps running, nothing is copied.
    // OAMADDR is the counter, so evaluation starts at the sprite OAMADDR points
    // to at dot 65 - the first one evaluated is treated as sprite 0.
    evalDot(c, sl) {
        if (c === 65) {
            this.secAddr = 0;
            this.evalInRange = false;
            this.evalDone = false;
            this.ovfCount = 0;
            this.sprite0Next = false;
            this.evalH = this.oamAddr >> 2;
            this.evalL = this.oamAddr & 3;
        }
        if (c & 1) {
            this.oamLatch = this.oam[this.oamAddr];
            return;
        }
        let H = this.evalH, L = this.evalL;
        const sec = this.secondaryOam;
        if (this.evalDone) {
            H = (H + 1) & 0x3F;
            if (this.secAddr >= 0x20) this.oamLatch = sec[this.secAddr & 0x1F];
        } else {
            const row = sl - this.oamLatch;
            if (!this.evalInRange && row >= 0 && row < ((this.ctrl & 0x20) ? 16 : 8)) this.evalInRange = true;
            if (this.secAddr < 0x20) {
                sec[this.secAddr] = this.oamLatch;
                if (this.evalInRange) {
                    if (c === 66) this.sprite0Next = true;
                    L++;
                    if ((++this.secAddr & 3) === 0) {
                        this.evalInRange = false;
                        L = 0;
                        H = (H + 1) & 0x3F;
                        if (H === 0) this.evalDone = true;
                    }
                } else {
                    H = (H + 1) & 0x3F;
                    if (H === 0) this.evalDone = true;
                }
            } else {
                this.oamLatch = sec[this.secAddr & 0x1F];
                if (this.evalInRange) {
                    this.status |= 0x20;        // sprite overflow
                    if (++L === 4) { H = (H + 1) & 0x3F; L = 0; }
                    if (this.ovfCount === 0) this.ovfCount = 3;
                    else if (--this.ovfCount === 0) { this.evalDone = true; L = 0; }
                } else {
                    H = (H + 1) & 0x3F;
                    L = (L + 1) & 3;
                    if (H === 0) this.evalDone = true;
                }
            }
        }
        this.evalH = H; this.evalL = L;
        this.oamAddr = (H << 2) | (L & 3);
    }

    // Sprite fetch dot (257-320): slot k = (c - 257) >> 3 does two unused
    // nametable fetches (257+8k, 259+8k), then reads its pattern low byte at
    // 261+8k and the high byte at 263+8k. Empty slots hold $FF bytes and fetch
    // tile $FF; their data is not used.
    spriteDot(c, sl) {
        const j = (c - 257) & 7;
        if (j & 1) return;
        const ext = this.extMapper;
        if (j < 4) {
            if (j === 0 && this.a12Mapper !== null) this.a12Set(false);
            if (ext !== null) ext.busRead(0x2000 | (this.v & 0x0FFF));
            return;
        }
        const i = (c - 257) >> 3;
        const sec = this.secondaryOam;
        const tile = sec[i * 4 + 1];
        const attr = sec[i * 4 + 2];
        let addr;
        if (this.ctrl & 0x20) {
            let row = (sl - sec[i * 4]) & 15;
            if (attr & 0x80) row = 15 - row;
            addr = ((tile & 1) << 12) + (((tile & 0xFE) + (row >> 3)) << 4) + (row & 7);
        } else {
            let row = (sl - sec[i * 4]) & 7;
            if (attr & 0x80) row = 7 - row;
            addr = ((this.ctrl & 0x08) << 9) + (tile << 4) + row;
        }
        if (j === 6) addr += 8;
        if (this.a12Mapper !== null) this.a12Set((addr & 0x1000) !== 0);
        let val = ext === null ? this.nes.mapper.ppuRead(addr & 0x1FFF) : ext.sprRead(addr & 0x1FFF);
        if (i >= this.spriteCount) return;
        if (attr & 0x40) val = REVERSE_BYTE[val];
        if (j === 4) {
            this.spritePatterns[i] = val | ((attr & 3) << 24);
            this.spritePositions[i] = sec[i * 4 + 3];
            this.spritePriorities[i] = (attr >> 5) & 1;
        } else {
            this.spritePatterns[i] = (this.spritePatterns[i] & 0xFF0000FF) | (val << 8);
        }
    }

    // OAM corruption, see the constructor. old / val: PPUMASK before and after.
    oamCorruptionCheck(old, val) {
        const was = (old & 0x18) !== 0, now = (val & 0x18) !== 0;
        if (was && !now) {
            if (this.scanline >= 240 && this.scanline !== this.preLine) return;
            const c = this.cycle - 1;       // the last dot clocked
            let row = -1;
            if (c >= 1 && c <= 64) row = (c - 1) >> 1;
            else if (c >= 257 && c <= 320) row = (((c - 257) >> 3) << 2) | Math.min((c - 257) & 7, 3);
            if (row >= 0) { this.corruptRows[row] = 1; this.corruptPending = true; }
        } else if (!was && now && this.corruptPending) {
            const oam = this.oam;
            for (let r = 1; r < 32; r++) {
                if (this.corruptRows[r]) oam.copyWithin(r * 8, 0, 8);
            }
            this.corruptRows.fill(0);
            this.corruptPending = false;
        }
    }

    // Value on the OAM data bus after the last dot of a rendering line, as a
    // $2004 read sees it: $FF while secondary OAM is cleared (1-64), the
    // evaluation's latch (65-256), the secondary OAM byte the sprite fetches
    // read (slot k: Y, tile, attribute, X, then X again), else its first byte.
    oamBus() {
        const c = this.cycle - 1;           // the last dot clocked
        if (c >= 1 && c <= 64) return 0xFF;
        if (c <= 0 || c > 320) return this.secondaryOam[0];
        if (c >= 257) {
            const j = (c - 257) & 7;
            return this.secondaryOam[(((c - 257) >> 3) << 2) | (j < 3 ? j : 3)];
        }
        return this.scanline < 240 ? this.oamLatch : this.secondaryOam[0];
    }

    reverseByte(b) {
        return REVERSE_BYTE[b & 0xFF];
    }

    saveState() {
        return {
            ctrl: this.ctrl, mask: this.mask, status: this.status, oamAddr: this.oamAddr,
            v: this.v, t: this.t, x: this.x, w: this.w, f: this.f,
            cycle: this.cycle, scanline: this.scanline, frame: this.frame,
            dataBuffer: this.dataBuffer, openBus: this.openBus, openBusTime: stateArray(this.openBusTime),
            dotClock: this.dotClock, vblSuppress: this.vblSuppress,
            vram: stateArray(this.vram),
            palette: stateArray(this.palette),
            oam: stateArray(this.oam),
            secondaryOam: stateArray(this.secondaryOam),
            bgLine: stateArray(this.bgLine),
            ntByte: this.ntByte, atByte: this.atByte, tileLo: this.tileLo,
            spriteCount: this.spriteCount,
            spritePatterns: stateArray(this.spritePatterns),
            spritePositions: stateArray(this.spritePositions),
            spritePriorities: stateArray(this.spritePriorities),
            spriteIndexes: stateArray(this.spriteIndexes),
            nmiOccurred: this.nmiOccurred, nmiOutput: this.nmiOutput,
            nmiPrevious: this.nmiPrevious, nmiDelay: this.nmiDelay,
            sprite0Hit: this.sprite0Hit, sprite0Present: this.sprite0Present,
            // per-dot core: evaluation state machine and A12 line
            evalDots: 1,
            oamLatch: this.oamLatch, secAddr: this.secAddr, evalH: this.evalH, evalL: this.evalL,
            evalInRange: this.evalInRange, evalDone: this.evalDone, ovfCount: this.ovfCount,
            sprite0Next: this.sprite0Next, oddSkip: this.oddSkip,
            corruptRows: this.corruptPending ? stateArray(this.corruptRows) : null,
            a12High: this.a12High, a12LowFor: Math.min(this.dotClock - this.a12LowSince, 1e6), a12Delay: this.a12Delay
        };
    }

    loadState(state) {
        this.ctrl = state.ctrl; this.mask = state.mask; this.status = state.status; this.oamAddr = state.oamAddr;
        this.v = state.v; this.t = state.t; this.x = state.x; this.w = state.w; this.f = state.f;
        if (state.cycle !== undefined) {
            this.cycle = state.cycle; this.scanline = state.scanline; this.frame = state.frame;
        }
        this.dataBuffer = state.dataBuffer;
        this.dotClock = state.dotClock || 0;
        this.openBus = state.openBus || 0;
        if (state.openBusTime) this.openBusTime.set(state.openBusTime);
        else this.openBusTime.fill(this.dotClock);
        this.vram.fill(0);
        this.vram.set(state.vram);
        this.palette.set(state.palette);
        this.oam.set(state.oam);
        this.secondaryOam.set(state.secondaryOam);
        if (state.bgLine) this.bgLine.set(state.bgLine);
        this.ntByte = state.ntByte; this.atByte = state.atByte; this.tileLo = state.tileLo || 0;
        if (state.spritePatterns) {
            this.spriteCount = state.spriteCount;
            this.spritePatterns.set(state.spritePatterns);
            this.spritePositions.set(state.spritePositions);
            this.spritePriorities.set(state.spritePriorities);
            this.spriteIndexes.set(state.spriteIndexes);
        }
        this.nmiOccurred = state.nmiOccurred; this.nmiOutput = state.nmiOutput;
        this.nmiPrevious = state.nmiPrevious; this.nmiDelay = state.nmiDelay;
        this.sprite0Hit = state.sprite0Hit; this.sprite0Present = state.sprite0Present;
        this.vblSuppress = !!state.vblSuppress;
        this.corruptRows.fill(0);
        this.corruptPending = !!state.corruptRows;
        if (state.corruptRows) this.corruptRows.set(state.corruptRows);
        if (state.evalDots) {
            this.oamLatch = state.oamLatch; this.secAddr = state.secAddr; this.evalH = state.evalH; this.evalL = state.evalL;
            this.evalInRange = state.evalInRange; this.evalDone = state.evalDone; this.ovfCount = state.ovfCount;
            this.sprite0Next = state.sprite0Next; this.oddSkip = !!state.oddSkip;
            this.a12High = state.a12High; this.a12LowSince = this.dotClock - state.a12LowFor; this.a12Delay = state.a12Delay;
        } else {
            // A state of the older core: the running line's evaluation counts as finished
            this.secAddr = this.spriteCount * 4; this.evalDone = true; this.evalInRange = false; this.ovfCount = 0;
            this.sprite0Next = this.sprite0Present; this.a12Delay = 0;
        }
        this.frameReady = false;
        this.spriteLineDirty = true;
        this.mirrorMode = -1;
        this.updatePaletteColors();
    }
}

// Bit-reversal lookup for horizontally flipped sprites
const REVERSE_BYTE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
    let b = i;
    b = ((b & 0xF0) >> 4) | ((b & 0x0F) << 4);
    b = ((b & 0xCC) >> 2) | ((b & 0x33) << 2);
    b = ((b & 0xAA) >> 1) | ((b & 0x55) << 1);
    REVERSE_BYTE[i] = b;
}

// Pattern nibble (4 pixels, leftmost in bit 3) -> 32-bit word whose bytes, in
// memory order, are those pixels' bits (0/1). Built through a byte view, so it
// matches the platform's byte order. A tile half of bgLine is then
// l | (h << 1) | (l | h) * (palette << 2): per byte the pixel (0-3) plus the
// palette bits if the pixel is opaque - no carry crosses a byte.
const NIBBLE_SPREAD = new Uint32Array(16);
{
    const bytes = new Uint8Array(NIBBLE_SPREAD.buffer);
    for (let n = 0; n < 16; n++) {
        for (let i = 0; i < 4; i++) bytes[n * 4 + i] = (n >> (3 - i)) & 1;
    }
}
