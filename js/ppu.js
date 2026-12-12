// ============================================================================
// PPU - Picture Processing Unit (2C02)
// ============================================================================
// The PPU is advanced with run(dots). Work is dispatched per dot range:
//  - dots 1-256 and 321-336 of rendering lines go through renderRange():
//    background fetches happen at their real dots (nametable, attribute and
//    the two pattern reads through mapper.ppuRead, coarse X/Y increments);
//    each fetched tile row is decoded into bgLine, and pixels are produced
//    from bgLine (+ fine X), the per-line sprite buffer and a palette table
//    of final colours;
//  - sprite pattern fetches happen at their real dots (slot k: 261+8k and
//    263+8k, see fetchSprites); sprite evaluation (dots 65-256 on hardware)
//    is computed in one step at dot 257 - its inputs cannot change in
//    between without a register access, and the two things visible earlier
//    are derived on demand: the overflow flag's dot (overflowDot) and the
//    OAM bus value read through $2004 (oamBus);
//  - dots with side effects (vblank set/clear, copyX + sprite evaluation at
//    257, the A12 rises of the line (computed at 257, see computeA12), copyY
//    on the pre-render line, the odd-frame skip decision, the NMI delay
//    countdown) are executed one at a time by tickSlow();
//  - everything else (hblank idle dots, vblank lines) is skipped in one step;
//    visible lines with rendering disabled are filled with the backdrop.
// Register side effects take place between run() calls; NES.syncPPU() runs
// the PPU up to the CPU access cycle before a register access.
// MMC3-style IRQs: a mapper with a12Rise() gets one call per filtered rising
// edge of PPU address line A12 (rendering fetches and CPU $2006/$2007
// accesses); dotsToNextEvent() predicts the next rise so the CPU syncs in time.
// MMC5-style mappers (setExtHook) take over nametable, attribute and pattern
// fetches (background and sprites separately) through renderRangeExt().
// PAL (setRegion('pal')): 312 lines (pre-render line 311), no odd-frame skip,
// red/green emphasis bits swapped; the 16/5 dot ratio lives in NES.dotFor().
const NMI_DELAY_DOTS = 2;       // NMI edge -> latched by the CPU (a $2002 read or NMI disable within this window suppresses it)
const OPEN_BUS_DECAY_DOTS = 3200000;   // ~600 ms of PPU dots
const A12_FILTER_DOTS = 10;            // MMC3 ignores A12 rises after less than ~3 CPU cycles low
const A12_RISE_ADJ = 3;                // the counter clock (and IRQ) takes effect 3 dots after the fetch slot's A12 rise (calibrated: mmc3_test 4-scanline_timing)
const ODD_SKIP_DOT = 338;              // odd-frame skip decided by the rendering state at this dot
const OVERFLOW_ADJ = 1;               // sprite overflow flag visible this many dots after the check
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

        // Final colours for the 32 palette entries (mirrors, greyscale and
        // colour emphasis resolved)
        this.paletteColors = new Uint32Array(32);
        // Nametable base offset (into vram) for each of the 4 logical nametables
        this.ntBase = new Int32Array(4);
        // --- mapper nametable hook (N163; see setNametableMemory) ---
        this.ntMem = this.vram;     // array the ntBase offsets index (vram itself unless a mapper supplies one)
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
        this.a12Rises = new Int16Array(10);
        this.a12Count = 0;
        this.a12Idx = 0;
        this.a12Next = 1000;     // next A12 rise dot on the current line (1000: none)
        this.a12LastHigh = 0;
        this.a12High = false;
        this.a12LowSince = -1e15;

        // MMC5-style fetch hook (mapper with ntFetch(), or null), see renderRangeExt
        this.extMapper = null;

        this.powerOn();
    }

    setA12Hook(mapper) {
        this.a12Mapper = mapper;
    }

    // Optional mapper fetch hooks (MMC5). A mapper given here must provide:
    //   ntFetch(v, slot, line)  background nametable byte for VRAM address v (slot 0-33 = tile
    //                           position in the line, slots 0-1 are fetched at dots 321-336 of the
    //                           previous line; line = scanline the tile is shown on)
    //   atFetch(v)              palette (0-3) of the tile from the last ntFetch
    //   bgRead(addr)            background pattern byte ($0000-$1FFF, PPUCTRL table bit included)
    //   sprRead(addr)           sprite pattern byte
    //   ntRead(addr) / ntWrite(addr, val)   $2000-$3EFF through $2007
    //   ppuScanline(sl)         scanline detection at dot 4 of rendered lines 0-239
    //   lineIrq                 true while the mapper wants the CPU synced at every dot 4 (IRQ armed)
    // With no hook the normal paths run unchanged (one null check per renderRange call).
    setExtHook(mapper) {
        this.extMapper = mapper;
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
        this.a12Next = 1000;
        this.a12Count = 0;
        this.a12High = false;
        this.a12LowSince = -1e15;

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
        switch (m) {
            case 5: {                                                               // mapper-defined (see setNametableMemory)
                const map = mapper.ntMap;
                nt[0] = map[0]; nt[1] = map[1]; nt[2] = map[2]; nt[3] = map[3];
                this.ntReadOnly = mapper.ntReadOnly | 0;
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
                // Overflow found by the sprite evaluation in progress
                if (this.scanline < 240 && this.cycle > 65 && this.cycle <= 257 &&
                    (this.mask & 0x18) !== 0 && (this.status & 0x20) === 0) {
                    const d = this.overflowDot();
                    if (d >= 0 && this.cycle > d) this.status |= 0x20;
                }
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
                if (v < 0x3F00) {
                    value = this.dataBuffer;
                    this.dataBuffer = this.ppuRead(v);
                } else {
                    // Palette reads are immediate; the buffer gets the nametable byte underneath
                    value = (this.readPalette(v) & 0x3F) | (this.openBusDecay() & 0xC0);
                    this.dataBuffer = this.ppuRead(v - 0x1000);
                }
                this.v = (this.v + (this.ctrl & 0x04 ? 32 : 1)) & 0x7FFF;
                if (this.a12Mapper) this.a12Cpu(this.v);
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
                if ((this.mask ^ val) & 0xE1) {
                    this.mask = val;
                    this.updatePaletteColors();
                } else {
                    this.mask = val;
                }
                break;

            case 0x2003: // OAMADDR
                this.oamAddr = val;
                break;

            case 0x2004: // OAMDATA
                this.oam[this.oamAddr] = val;
                this.oamAddr = (this.oamAddr + 1) & 0xFF;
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
                }
                break;

            case 0x2007: // PPUDATA
                if (this.a12Mapper) this.a12Cpu(this.v);
                this.ppuWrite(this.v, val);
                this.v = (this.v + (this.ctrl & 0x04 ? 32 : 1)) & 0x7FFF;
                if (this.a12Mapper) this.a12Cpu(this.v);
                break;
        }
        // PPUCTRL changes the pattern tables: redo this line's A12 rises
        if (addr === 0x2000 && this.a12Mapper && this.cycle >= 257) this.computeA12();
    }

    // ------------------------------------------------------------------
    // PPU A12 (MMC3 IRQ clock). A rise of A12 is passed to the mapper
    // (a12Rise()) if A12 was low for at least A12_FILTER_DOTS before (the
    // MMC3's M2 filter). During rendering the rises follow from the fetch
    // pattern, so they are derived per line from PPUCTRL and the sprites'
    // pattern tables (computeA12, at dot 257) instead of tracking every
    // fetch. Outside rendering the bus carries v ($2006 / $2007 accesses).
    // ------------------------------------------------------------------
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

    // Rise dots of A12 for the sprite fetches (257-320) and the next line's
    // first two background tiles (321-336) of the current rendering line.
    // Slot k of the sprite fetches (dots 257+8k..264+8k) puts its pattern
    // address on the bus at dot 260+8k; a rise counts after >= 10 low dots.
    // Also records when A12 goes low for the rest of the line.
    computeA12() {
        const ctrl = this.ctrl;
        const n = this.a12Rises;
        let cnt = 0;
        const c = this.cycle;
        let lastHigh = (ctrl & 0x10) ? 256 : -1000;      // BG fetches at $1000 keep A12 high until 256
        const tall = (ctrl & 0x20) !== 0;
        for (let k = 0; k < 8; k++) {
            const hi = tall ? (k < this.spriteCount ? (this.secondaryOam[k * 4 + 1] & 1) : 1) : (ctrl & 0x08);
            if (hi) {
                const rise = 260 + 8 * k;
                if (rise - lastHigh >= A12_FILTER_DOTS && rise + A12_RISE_ADJ >= c) n[cnt++] = rise + A12_RISE_ADJ;
                lastHigh = rise + 4;
            }
        }
        if (ctrl & 0x10) {
            if (324 - lastHigh >= A12_FILTER_DOTS && 324 + A12_RISE_ADJ >= c) n[cnt++] = 324 + A12_RISE_ADJ;
            lastHigh = 336;
        }
        this.a12Count = cnt;
        this.a12Idx = 0;
        this.a12Next = cnt > 0 ? n[0] : 1000;
        if (lastHigh > 0) {
            this.a12High = false;
            this.a12LowSince = this.dotClock + (lastHigh + 1 - c);
        }
    }

    // A12 rise during rendering (called at dot a12Next)
    a12Render() {
        this.a12Mapper.a12Rise();
        const i = ++this.a12Idx;
        this.a12Next = i < this.a12Count ? this.a12Rises[i] : 1000;
    }

    // Start of a rendering line with background patterns at $1000: the first
    // pattern fetch (dot 5) raises A12, which counts if A12 has been low long
    // enough (after vblank or with rendering off). lineStart = dotClock of dot 0.
    a12LineStart(lineStart) {
        if ((this.ctrl & 0x10) && (this.mask & 0x18) && !this.a12High &&
            lineStart + 4 - this.a12LowSince >= A12_FILTER_DOTS) {
            this.a12Next = 4 + A12_RISE_ADJ;
        }
    }

    // Earliest dot of a line's first A12 rise during rendering (-1: none)
    a12FirstRise() {
        const ctrl = this.ctrl;
        if (ctrl & 0x20) return 260 + A12_RISE_ADJ;                      // 8x16: depends on the sprites; 260 is the earliest
        if (ctrl & 0x08) return (ctrl & 0x10) ? -1 : 260 + A12_RISE_ADJ; // sprites $1000
        return (ctrl & 0x10) ? 324 + A12_RISE_ADJ : -1;                  // sprites $0000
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
        this.run(1);
    }

    // Advance the PPU by n dots.
    run(n) {
        const end = this.dotClock + n;
        const pre = this.preLine;
        while (n > 0) {
            this.dotClock = end - n;
            if (this.nmiDelay > 0) { this.tickSlow(); n--; continue; }

            const c = this.cycle;
            const sl = this.scanline;
            let next; // exclusive end of an idle stretch on this line

            if ((this.mask & 0x18) !== 0) {
                if (sl < 240 || sl === pre) {
                    const a = this.a12Next;
                    if (c >= 1 && c <= 256) {
                        if ((c === 1 && sl === pre) || c === a) { this.tickSlow(); n--; continue; }
                        let e = c + n;
                        if (e > 257) e = 257;
                        if (a > c && a < e) e = a;
                        this.renderRange(c, e);
                        n -= e - c;
                        this.cycle = e;
                        continue;
                    }
                    if (c >= 321 && c <= 336) {
                        if (c === a) { this.tickSlow(); n--; continue; }
                        let e = c + n;
                        if (e > 337) e = 337;
                        if (a > c && a < e) e = a;
                        this.renderRange(c, e);
                        n -= e - c;
                        this.cycle = e;
                        continue;
                    }
                    if (c === 257 || c === a ||
                        (sl === pre && ((c >= 280 && c <= 304) || (c === ODD_SKIP_DOT && this.f === 1 && !this.pal)))) {
                        this.tickSlow(); n--; continue;
                    }
                    if (c === 0) next = 1;
                    else if (c < 321) next = (sl === pre && c < 280) ? 280 : 321;
                    else next = (sl === pre && this.f === 1 && !this.pal && c < ODD_SKIP_DOT) ? ODD_SKIP_DOT : 341;
                    if (a > c && a < next) next = a;
                } else {
                    if (c === 257 || (sl === 241 && c === 1)) { this.tickSlow(); n--; continue; }
                    if (c < 1 && sl === 241) next = 1;
                    else if (c < 257) next = 257;
                    else next = 341;
                }
            } else {
                if (c === 1 && (sl === 241 || sl === pre)) { this.tickSlow(); n--; continue; }
                if (sl < 240 && c >= 1 && c <= 256) {
                    // Rendering disabled: backdrop colour
                    let e = c + n;
                    if (e > 257) e = 257;
                    this.fillBackdrop(c, e);
                    n -= e - c;
                    this.cycle = e;
                    continue;
                }
                next = (c < 1 && (sl === 241 || sl === pre || sl < 240)) ? 1 : 341;
            }

            if (this.oddSkip && next > 340) next = 340;
            let skip = next - c;
            if (skip > n) skip = n;
            // Sprite pattern fetches of the dots passed (257-320 of a visible line, rendering on)
            if (c <= 320 && c + skip > 258 && sl < 240 && (this.mask & 0x18) !== 0) this.fetchSprites(c, c + skip);
            n -= skip;
            this.cycle = c + skip;
            if (this.cycle > 340 || (this.cycle === 340 && this.oddSkip)) this.nextLine(end - n);
        }
        this.dotClock = end;
    }

    // Number of dots to run until the next dot whose effect the CPU must see
    // without touching a PPU register (NMI edge/trigger, vblank / frame end,
    // mapper A12 rise). May err on the early side, never late.
    dotsToNextEvent() {
        if (this.nmiDelay > 0) return this.nmiDelay;
        const pre = this.preLine;
        const FRAME = (pre + 1) * 341 - 1;      // one dot short: the odd frame may skip one
        const sl = this.scanline, c = this.cycle;
        const pos = sl * 341 + c;
        let d = 241 * 341 + 1 - pos;           // vblank flag set at (241, 1)
        if (d < 0) d += FRAME;
        if (this.a12Mapper && (this.mask & 0x18) !== 0) {
            const first = this.a12FirstRise();
            let t = -1;
            const render = sl < 240 || sl === pre;
            if (render && this.a12Next < 1000 && this.a12Next >= c) {
                t = this.a12Next - c;
            } else if (render && c <= 257) {
                if (first >= c) t = first - c;
            }
            if (t < 0) {
                // first rise on the next rendering line
                const line = sl < 239 ? sl + 1 : sl === pre ? 0 : pre;
                let start = line * 341 - pos - 1;
                if (start < 0) start += FRAME;
                let f = first;
                // early rise at the start of a line (BG at $1000 after a long low phase)
                if ((this.ctrl & 0x10) && !this.a12High &&
                    this.dotClock + start + 4 - this.a12LowSince >= A12_FILTER_DOTS) f = 4 + A12_RISE_ADJ;
                if (f >= 0) t = start + f;
            }
            if (t >= 0 && t < d) d = t;
        }
        if (this.extMapper !== null && this.extMapper.lineIrq && (this.mask & 0x18) !== 0) {
            // MMC5 scanline detection at dot 4 of the next rendered line 0-239
            let t;
            if (sl < 240 && c <= 4) t = 4 - c;
            else {
                const line = sl < 239 ? sl + 1 : 0;
                let start = line * 341 - pos - 1;
                if (start < 0) start += FRAME;
                t = start + 4;
            }
            if (t < d) d = t;
        }
        return d + 1;
    }

    // lineStart: dotClock of the new line's dot 0
    nextLine(lineStart) {
        this.cycle = 0;
        this.scanline++;
        this.a12Next = 1000;
        this.a12Count = 0;
        this.a12Idx = 0;
        this.oddSkip = false;
        if (this.scanline > this.preLine) {
            this.scanline = 0;
            this.frame++;
            this.f ^= 1;
        }
        if (this.a12Mapper && (this.scanline < 240 || this.scanline === this.preLine)) this.a12LineStart(lineStart);
    }

    // One dot, all side effects (used for the dots that have them).
    tickSlow() {
        if (this.nmiDelay > 0) {
            this.nmiDelay--;
            if (this.nmiDelay === 0 && this.nmiOutput && this.nmiOccurred) {
                this.nes.cpu.triggerNMI();
            }
        }

        const c = this.cycle;
        const sl = this.scanline;
        const preLine = sl === this.preLine;
        const visibleLine = sl < 240;
        const rendering = (this.mask & 0x18) !== 0;

        if (rendering) {
            const renderLine = preLine || visibleLine;
            if (renderLine) {
                if ((c >= 1 && c <= 256) || (c >= 321 && c <= 336)) {
                    this.renderRange(c, c + 1);
                } else if (c === 257) {
                    this.v = (this.v & 0xFBE0) | (this.t & 0x041F); // copyX
                    this.oamAddr = 0;
                } else if (c > 257 && c <= 320 && visibleLine) {
                    this.fetchSprites(c, c + 1);
                }
            }

            // Sprite evaluation (for the next line)
            if (c === 257) {
                if (visibleLine) {
                    this.evaluateSprites();
                } else {
                    this.spriteCount = 0;
                    this.spriteLineDirty = true;
                }
                if (renderLine && this.a12Mapper) this.computeA12();
            }

            // Mapper A12 clock (MMC3 IRQ counter)
            if (c === this.a12Next && renderLine) this.a12Render();

            // Odd frame: the last dot of the pre-render line is skipped if
            // rendering is enabled at ODD_SKIP_DOT (NTSC only)
            if (c === ODD_SKIP_DOT && preLine && this.f === 1 && !this.pal) this.oddSkip = true;
        } else if (visibleLine && c >= 1 && c <= 256) {
            this.fillBackdrop(c, c + 1);
        }

        // VBlank
        if (sl === 241 && c === 1) {
            if (!this.vblSuppress) {
                this.nmiOccurred = true;
                this.nmiChange(NMI_DELAY_DOTS);
            }
            this.vblSuppress = false;
            this.frameReady = true;
        }

        // Pre-render line
        if (preLine) {
            if (c === 1) {
                this.nmiOccurred = false;
                this.nmiChange(0);
                this.status &= ~0x60; // Clear sprite 0 hit + sprite overflow
                this.sprite0Hit = false;
            }
            if (rendering && c >= 280 && c <= 304) {
                this.v = (this.v & 0x841F) | (this.t & 0x7BE0); // copyY
            }
        }

        this.cycle = c + 1;
        if (this.cycle > 340 || (this.cycle === 340 && this.oddSkip)) this.nextLine(this.dotClock + 1);
    }

    // Visible line, rendering disabled: output the backdrop colour (or the
    // palette entry v points at, if v is in palette space) for dots [c0, c1).
    fillBackdrop(c0, c1) {
        const v = this.v & 0x3FFF;
        const color = v >= 0x3F00 ? this.paletteColors[v & 0x1F] : this.paletteColors[0];
        const base = this.scanline * 256 - 1;
        this.frameBuffer.fill(color, base + c0, base + c1);
    }

    // Background fetches for dots [c0, c1) which lie within 1-256 or within
    // 321-336 of a rendering line, plus pixel output on visible lines.
    // Rendering must be enabled.
    renderRange(c0, c1) {
        if (this.extMapper !== null) { this.renderRangeExt(c0, c1); return; }
        const sl = this.scanline;
        const mapper = this.nes.mapper;
        if (mapper.mirroring !== this.mirrorMode) this.updateMirroring();

        const vram = this.ntMem, nt = this.ntBase, bgLine = this.bgLine;
        const bgTable = (this.ctrl & 0x10) << 8;
        let v = this.v;
        let ntByte = this.ntByte, atByte = this.atByte, tileLo = this.tileLo;

        // Skip straight to the first dot that does something (odd dots and multiples of 8)
        let d = c0;
        if ((d & 1) === 0 && (d & 7) !== 0) d++;
        for (; d < c1; d++) {
            if ((d & 7) === 1 && d + 8 <= c1) {
                // Whole 8-dot fetch group at once (same accesses, same order)
                const ntOff = nt[(v >> 10) & 3];
                ntByte = vram[ntOff | (v & 0x3FF)];
                atByte = vram[ntOff | 0x3C0 | ((v >> 4) & 0x38) | ((v >> 2) & 0x07)];
                if (v & 0x40) atByte >>= 4;
                if (v & 2) atByte >>= 2;
                atByte &= 3;
                const addr = bgTable + (ntByte << 4) + ((v >> 12) & 7);
                tileLo = mapper.ppuRead(addr);
                const tileHi = mapper.ppuRead(addr + 8);
                let p = d < 321 ? d + 15 : d - 321;
                const a = atByte << 2;
                for (let b = 7; b >= 0; b--, p++) {
                    const pix = ((tileLo >> b) & 1) | (((tileHi >> b) & 1) << 1);
                    bgLine[p] = pix !== 0 ? (a | pix) : 0;
                }
                if ((v & 0x001F) === 31) {
                    v = (v & ~0x001F) ^ 0x0400;
                } else {
                    v++;
                }
                d += 7;
                continue;
            }
            switch (d & 7) {
                case 1:
                    ntByte = vram[nt[(v >> 10) & 3] | (v & 0x3FF)];
                    break;
                case 3:
                    atByte = vram[nt[(v >> 10) & 3] | 0x3C0 | ((v >> 4) & 0x38) | ((v >> 2) & 0x07)];
                    if (v & 0x40) atByte >>= 4;
                    if (v & 2) atByte >>= 2;
                    atByte &= 3;
                    break;
                case 5:
                    tileLo = mapper.ppuRead(bgTable + (ntByte << 4) + ((v >> 12) & 7));
                    break;
                case 7: {
                    const tileHi = mapper.ppuRead(bgTable + (ntByte << 4) + ((v >> 12) & 7) + 8);
                    // Decode the tile row into its slot (2 prefetched tiles come first)
                    let p = d < 321 ? ((d + 15) & ~7) : (d - 321) & ~7;
                    const a = atByte << 2;
                    for (let b = 7; b >= 0; b--, p++) {
                        const pix = ((tileLo >> b) & 1) | (((tileHi >> b) & 1) << 1);
                        bgLine[p] = pix !== 0 ? (a | pix) : 0;
                    }
                    break;
                }
                case 0:
                    // incrementX
                    if ((v & 0x001F) === 31) {
                        v = (v & ~0x001F) ^ 0x0400;
                    } else {
                        v++;
                    }
                    break;
            }
        }

        if (c1 === 257) {
            // incrementY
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

        if (sl < 240 && c0 <= 256) this.drawPixels(c0 - 1, c1 - 1);
    }

    // renderRange for a mapper with fetch hooks (setExtHook): the same dot
    // schedule, but nametable / attribute / pattern fetches go through the
    // mapper, which also sees the tile position (vertical split) and gets the
    // scanline detection at dot 4.
    renderRangeExt(c0, c1) {
        const sl = this.scanline;
        const m = this.extMapper;
        if (c0 <= 4 && c1 > 4 && sl < 240) m.ppuScanline(sl);

        const bgLine = this.bgLine;
        const bgTable = (this.ctrl & 0x10) << 8;
        const nextLine = sl === this.preLine ? 0 : sl + 1;
        let v = this.v;
        let ntByte = this.ntByte, atByte = this.atByte, tileLo = this.tileLo;

        let d = c0;
        if ((d & 1) === 0 && (d & 7) !== 0) d++;
        for (; d < c1; d++) {
            switch (d & 7) {
                case 1: {
                    const slot = d < 321 ? (d + 15) >> 3 : (d - 321) >> 3;
                    ntByte = m.ntFetch(v, slot, d < 321 ? sl : nextLine);
                    break;
                }
                case 3:
                    atByte = m.atFetch(v);
                    break;
                case 5:
                    tileLo = m.bgRead(bgTable + (ntByte << 4) + ((v >> 12) & 7));
                    break;
                case 7: {
                    const tileHi = m.bgRead(bgTable + (ntByte << 4) + ((v >> 12) & 7) + 8);
                    let p = d < 321 ? ((d + 15) & ~7) : (d - 321) & ~7;
                    const a = atByte << 2;
                    for (let b = 7; b >= 0; b--, p++) {
                        const pix = ((tileLo >> b) & 1) | (((tileHi >> b) & 1) << 1);
                        bgLine[p] = pix !== 0 ? (a | pix) : 0;
                    }
                    break;
                }
                case 0:
                    if ((v & 0x001F) === 31) v = (v & ~0x001F) ^ 0x0400;
                    else v++;
                    break;
            }
        }

        if (c1 === 257) {
            if ((v & 0x7000) !== 0x7000) {
                v += 0x1000;
            } else {
                v &= ~0x7000;
                let y = (v & 0x03E0) >> 5;
                if (y === 29) { y = 0; v ^= 0x0800; }
                else if (y === 31) y = 0;
                else y++;
                v = (v & ~0x03E0) | (y << 5);
            }
        }

        this.v = v;
        this.ntByte = ntByte; this.atByte = atByte; this.tileLo = tileLo;

        if (sl < 240 && c0 <= 256) this.drawPixels(c0 - 1, c1 - 1);
    }

    // Output pixels x0..x1-1 of the current (visible) line.
    drawPixels(x0, x1) {
        const mask = this.mask;
        const fb = this.frameBuffer, pc = this.paletteColors;
        const base = this.scanline * 256;
        const bgLine = this.bgLine, fx = this.x;
        const bgStart = (mask & 0x08) ? ((mask & 0x02) ? 0 : 8) : 256;
        const spStart = (mask & 0x10) ? ((mask & 0x04) ? 0 : 8) : 256;

        if (spStart < x1 && this.spriteLineDirty) this.buildSpriteLine();
        const spLine = this.spriteLine;

        if (spStart >= x1 || this.spriteLineEmpty) {
            // Background only
            if (bgStart <= x0) {
                for (let x = x0; x < x1; x++) fb[base + x] = pc[bgLine[x + fx]];
            } else {
                const backdrop = pc[0];
                for (let x = x0; x < x1; x++) fb[base + x] = x >= bgStart ? pc[bgLine[x + fx]] : backdrop;
            }
            return;
        }

        for (let x = x0; x < x1; x++) {
            const b = x >= bgStart ? bgLine[x + fx] : 0;
            const s = x >= spStart ? spLine[x] : 0;
            let color;
            if (s === 0) {
                color = pc[b];
            } else if (b === 0) {
                color = pc[16 | (s & 0x0F)];
            } else {
                // Sprite 0 hit (never at x = 255; clipping handled via bgStart/spStart)
                if ((s & 0x40) !== 0 && x !== 255) this.status |= 0x40;
                color = (s & 0x20) ? pc[b] : pc[16 | (s & 0x0F)];
            }
            fb[base + x] = color;
        }
    }

    buildSpriteLine() {
        const line = this.spriteLine;
        line.fill(0);
        let any = 0;
        for (let i = this.spriteCount - 1; i >= 0; i--) {
            const pattern = this.spritePatterns[i];
            const pos = this.spritePositions[i];
            let attr = (((pattern >> 24) & 3) << 2) | (this.spritePriorities[i] << 5);
            if (this.sprite0Present && this.spriteIndexes[i] === 0) attr |= 0x40;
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

    evaluateSprites() {
        const h = this.ctrl & 0x20 ? 16 : 8;
        const oam = this.oam, sec = this.secondaryOam;
        const sl = this.scanline;
        let count = 0;
        let i = 0;
        this.sprite0Present = false;

        for (; i < 64 && count < 8; i++) {
            const row = sl - oam[i * 4];
            if (row >= 0 && row < h) {
                if (i === 0) this.sprite0Present = true;
                const s = count * 4, o = i * 4;
                sec[s] = oam[o]; sec[s + 1] = oam[o + 1]; sec[s + 2] = oam[o + 2]; sec[s + 3] = oam[o + 3];
                this.spriteIndexes[count] = i;
                count++;
            }
        }
        this.spriteCount = count;
        this.spriteLineDirty = true;
        // The patterns arrive with the fetches at dots 261-320; a slot whose fetch never
        // happens (rendering switched off in between) stays empty
        for (let k = 0; k < count; k++) this.spritePatterns[k] = 0;

        // Sprite overflow, including the hardware's buggy diagonal OAM scan
        if (count === 8) {
            let m = 0;
            for (; i < 64; i++) {
                const row = sl - oam[i * 4 + m];
                if (row >= 0 && row < h) {
                    this.status |= 0x20;
                    break;
                }
                m = (m + 1) & 3;
            }
        }
    }

    // Dot of the current line at which sprite evaluation (dots 65-256) sets
    // the overflow flag, or -1. Evaluation itself runs at dot 257; this is
    // only used when $2002 is read during dots 65-256 of a visible line.
    // Timing: 2 dots per OAM entry checked, 8 for each one copied.
    overflowDot() {
        const h = this.ctrl & 0x20 ? 16 : 8;
        const oam = this.oam, sl = this.scanline;
        let dot = 65, count = 0, i = 0;
        for (; i < 64 && count < 8; i++) {
            const row = sl - oam[i * 4];
            if (row >= 0 && row < h) { count++; dot += 8; } else dot += 2;
        }
        if (count < 8) return -1;
        let m = 0;
        for (; i < 64; i++) {
            const row = sl - oam[i * 4 + m];
            if (row >= 0 && row < h) return dot + OVERFLOW_ADJ;
            m = (m + 1) & 3;
            dot += 2;
        }
        return -1;
    }

    // Sprite pattern fetches of the dots [c0, c1) within 257-320: slot k
    // (dots 257+8k .. 264+8k) reads its low pattern byte at dot 261+8k and
    // the high byte at 263+8k, with PPUCTRL and the CHR banks as they are at
    // that dot (the same positions within the 8-dot group as the background
    // fetches).  Empty slots fetch tile $FF on hardware; those reads have no
    // effect here apart from A12, which computeA12 accounts for.
    fetchSprites(c0, c1) {
        const mapper = this.nes.mapper;
        const h = this.ctrl & 0x20 ? 16 : 8;
        const sec = this.secondaryOam;
        let i = (c0 - 264) >> 3;
        if (i < 0) i = 0;
        for (; i < this.spriteCount; i++) {
            const loDot = 261 + 8 * i, hiDot = loDot + 2;
            if (loDot >= c1) break;
            const doLo = loDot >= c0, doHi = hiDot >= c0 && hiDot < c1;
            if (!doLo && !doHi) continue;
            const y = sec[i * 4];
            const tile = sec[i * 4 + 1];
            const attr = sec[i * 4 + 2];
            const x = sec[i * 4 + 3];

            let row = (this.scanline - y) & (h - 1);
            if (attr & 0x80) row = h - 1 - row;

            let addr;
            if (h === 8) {
                addr = ((this.ctrl & 0x08) << 9) + (tile << 4) + row;
            } else {
                const table = (tile & 1) << 12;
                let tileNum = tile & 0xFE;
                if (row >= 8) {
                    tileNum++;
                    row -= 8;
                }
                addr = table + (tileNum << 4) + row;
            }

            const ext = this.extMapper !== null;
            if (doLo) {
                let lo = ext ? mapper.sprRead(addr & 0x1FFF) : mapper.ppuRead(addr & 0x1FFF);
                if (attr & 0x40) lo = REVERSE_BYTE[lo];
                this.spritePatterns[i] = lo | ((attr & 3) << 24);
                this.spritePositions[i] = x;
                this.spritePriorities[i] = (attr >> 5) & 1;
            }
            if (doHi) {
                let hi = ext ? mapper.sprRead((addr + 8) & 0x1FFF) : mapper.ppuRead((addr + 8) & 0x1FFF);
                if (attr & 0x40) hi = REVERSE_BYTE[hi];
                this.spritePatterns[i] = (this.spritePatterns[i] & 0xFF0000FF) | (hi << 8);
            }
        }
        this.spriteLineDirty = true;
    }

    // Value on the OAM data bus at the current dot of a rendering line, as a
    // $2004 read sees it (NESdev "PPU sprite evaluation"):
    //  dots 1-64    secondary OAM is being cleared: $FF
    //  dots 65-256  evaluation: the byte last read from primary OAM (odd dots
    //               read, even dots write to secondary OAM); the state machine
    //               is replayed up to the current dot
    //  dots 257-320 secondary OAM of slot k = (dot - 257) / 8: Y, tile,
    //               attribute, X, then X again for the rest of the slot
    //  dots 321-340, 0  first byte of secondary OAM
    // Evaluation does not run on the pre-render line (its bus shows what the
    // secondary OAM holds).
    oamBus() {
        const c = this.cycle, sl = this.scanline;
        if (c >= 1 && c <= 64) return 0xFF;
        if (c === 0 || c > 320) return this.secByte(0);
        if (c >= 257) {
            const j = (c - 257) & 7;
            return this.secByte((((c - 257) >> 3) << 2) | (j < 3 ? j : 3));
        }
        if (sl >= 240) return this.secByte(0);
        const oam = this.oam, h = this.ctrl & 0x20 ? 16 : 8;
        let n = 0, m = 0, found = 0, latch = 0xFF, left = 0;
        let mode = 0;       // 0 check Y, 1 copy bytes 1-3, 3 overflow search, 5 overflow found, 4 done
        for (let d = 65; d <= c; d++) {
            if (d & 1) { latch = oam[(n << 2) | (mode === 0 || mode === 4 ? 0 : m)]; continue; }
            const row = sl - latch, hit = row >= 0 && row < h;
            if (mode === 0) {
                if (hit) { mode = 1; m = 1; }
                else if (++n === 64) { n = 0; mode = 4; }
            } else if (mode === 1) {
                if (++m === 4) {
                    m = 0; found++;
                    if (++n === 64) { n = 0; mode = 4; }
                    else mode = found === 8 ? 3 : 0;
                }
            } else if (mode === 3) {
                if (hit) { mode = 5; left = 3; m = (m + 1) & 3; if (m === 0) n = (n + 1) & 63; }
                else { m = (m + 1) & 3; if (++n === 64) { n = 0; mode = 4; } }
            } else if (mode === 5) {
                m = (m + 1) & 3; if (m === 0) n = (n + 1) & 63;
                if (--left === 0) mode = 4;
            } else {
                n = (n + 1) & 63;
            }
        }
        return latch;
    }

    // Byte i of secondary OAM as the sprite fetches see it: found sprites,
    // then sprite 63's Y in the first empty slot, $FF everywhere else.
    secByte(i) {
        const k = i >> 2;
        if (k < this.spriteCount) return this.secondaryOam[i];
        return (k === this.spriteCount && (i & 3) === 0) ? this.oam[252] : 0xFF;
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
            spriteDots: 1          // sprite patterns are fetched at dots 261-320 (older states: all at 321)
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
        // A state from before the per-dot sprite fetches, saved inside the fetch window: catch up
        if (!state.spriteDots && this.cycle > 257 && this.cycle <= 321 && this.scanline < 240 && (this.mask & 0x18) !== 0) {
            this.fetchSprites(258, this.cycle);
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
