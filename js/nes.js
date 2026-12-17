// ============================================================================
// NES - Main emulator class
// ============================================================================
// Timing model
// ------------
// The CPU is the master: cpu.cycles counts CPU cycles since power-on, and
// every bus access is one cycle (see cpu.js). PPU and APU run lazily behind
// it and are caught up only when something must see their exact state:
//
//  PPU  ppu.dotClock = dots executed so far. syncPPUTo(c) runs the PPU to
//       dotFor(c): NTSC 3 dots per CPU cycle, PAL 16/5 (fractions are carried
//       exactly by computing from a base point). Before a PPU register access,
//       mapper register write or OAM-DMA write in CPU cycle k the PPU is run
//       to dotFor(k) (the dots of cycle k itself run afterwards). `eventCycle`
//       is the first CPU cycle at which a PPU event the CPU must see without
//       touching a register can happen (vblank/NMI, frame end, mapper IRQ);
//       the CPU syncs to its interrupt poll point once that cycle is reached.
//       Both chips divide one master clock (NTSC: CPU /12, PPU /4; PAL: /16
//       and /5), and a console powers up with the two dividers in one of
//       several phases. `alignment` (0-3, master clocks) is that phase: a
//       read or interrupt poll of CPU cycle k sees the PPU at master clock
//       k * 12 + alignment, a write 2 master clocks later (the CPU drives a
//       write later in the cycle than it samples a read). On NTSC this gives
//       two distinguishable cases: alignment 0/1 - reads and writes see the
//       same dot (the default, calibrated against the test ROMs) - and 2/3 -
//       a write lands one dot later than a read of the same cycle.
//
//  APU  APU contract (for js/apu.js):
//       * apu.step() is called exactly once per CPU cycle, in order. `apuCycle`
//         is the number of CPU cycles stepped so far (absolute, like cpu.cycles).
//       * Before any access to $4000-$4017 (read or write, including $4015,
//         $4016 and $4017) in CPU cycle k (k = cpu.cycles during the access),
//         apu.step() has been called for all cycles <= k, i.e. the APU step of
//         the access cycle itself has already run: a read sees the state after
//         that step, a write takes effect from the step of cycle k+1 on.
//         (This is what passes blargg_apu_2005 08.irq_timing, apu_reset
//         4017_timing and cpu_interrupts_v2 3/5 with the current apu.js.)
//       * At each interrupt poll (end of the second-to-last cycle p-1 of an
//         instruction, p = poll point) the APU has been stepped for all
//         cycles < p, so an IRQ the APU asserts (cpu.setIRQ) during cycle p-1
//         is taken after the current instruction, one asserted later is taken
//         after the next one.
//       * DMA get (read) cycles are the odd CPU cycles (= odd APU cycles, both
//         counters start at 0 at power-on).
//       * apu.reset(soft): soft === true for the reset button (nes.reset()),
//         false at power-on (nes.powerOn(), loadROM).
//       * apu.setRegion('ntsc'|'pal') is called by setRegion() if it exists.
//       * DMC DMA: see scheduleDmcDma() / dmcDmaDone() below (used by the
//         APU's DMC reader; cpu.stallCycles is no longer used by it).
//
//  Mapper  A mapper with a cpuClock hook (CPU-cycle IRQ counters, expansion
//       audio, the FDS drive) shares the APU's clock and contract:
//       mapper.cpuClock(1) is called exactly once per CPU cycle, in order,
//       directly before apu.step() of the same cycle.  Before a mapper
//       register access ($4018-$5FFF, writes to $8000-$FFFF) in cycle k and at
//       every interrupt poll it has been ticked like the APU (all cycles <= k
//       resp. < p), so its IRQ line and its audio level are exact to the
//       cycle.  A mapper whose ROM reads have side effects sets
//       readSideEffects (the CPU then performs dummy reads of ROM for real).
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
        this.eventCycle = 0;        // CPU cycle by which the PPU must be synced (see above)
        this.apuCycle = 0;          // CPU cycles the APU has been stepped
        this.ppuBaseCycle = 0;      // dotFor(c) = ppuBaseDot + (c - ppuBaseCycle) * ratio
        this.ppuBaseDot = 0;
        this.alignment = 0;         // CPU/PPU clock phase in master clocks (0-3), see above
        this.pal = false;
        this.running = false;
        this.paused = false;
        this.mapperClock = false;
        this.mapperReadLow = false; // mapper has readLow() for $4020-$5FFF
        this.mapperRegs6000 = false; // mapper has registers at $6000-$7FFF (mapper.regs6000)
        this.mapperIO = false;
        this.fdsBios = null;        // FDS BIOS (8 KB), see setFdsBios()
        this.region = 'ntsc';      // 'ntsc' | 'pal'
        this.frameRate = 60.0988;   // video frames per second for the current region
    }

    // ---------------------------------------------------------------- region
    setRegion(region) {
        this.region = region === 'pal' ? 'pal' : 'ntsc';
        this.frameRate = this.region === 'pal' ? 50.007 : 60.0988;
        // Rebase the CPU -> PPU clock conversion at the current point
        this.ppuBaseCycle = this.cpu.cycles;
        this.ppuBaseDot = this.ppu.dotClock;
        this.pal = this.region === 'pal';
        if (this.ppu.setRegion) this.ppu.setRegion(this.region);
        if (this.apu.setRegion) this.apu.setRegion(this.region);
        this.updateEventCycle();
    }

    // CPU/PPU clock alignment (0-3 master clocks, see the timing model above).
    // Takes effect from the current cycle on.
    setAlignment(a) {
        a |= 0;
        if (a < 0 || a > 3) a = 0;
        this.syncPPUTo(this.cpu.cycles);
        this.ppuBaseCycle = this.cpu.cycles;
        this.ppuBaseDot = this.ppu.dotClock;
        this.alignment = a;
        this.updateEventCycle();
    }

    // Returns 'ntsc' or 'pal' for an iNES header (Uint8Array of 16 bytes) and
    // an optional file name: NES 2.0 timing byte, iNES byte 9 bit 0, then
    // name tags such as "(Europe)" / "(E)" / "(USA)"; default NTSC.
    detectRegion(header, name) {
        if (header && header.length >= 16) {
            if ((header[7] & 0x0C) === 0x08) {
                // NES 2.0: byte 12 bits 0-1 = 0 NTSC, 1 PAL, 2 multi-region, 3 Dendy
                const t = header[12] & 3;
                if (t === 1 || t === 3) return 'pal';
                if (t === 0) return 'ntsc';
            } else if (header[12] === 0 && header[13] === 0 && header[14] === 0 && header[15] === 0) {
                // iNES 1.0 (bytes 12-15 zero, so byte 9 is not garbage from an old dumper)
                if (header[9] & 1) return 'pal';
            }
        }
        if (name) {
            const tags = [];
            const re = /[(\[]([^)\]]*)[)\]]/g;
            let m;
            while ((m = re.exec(name))) for (const t of m[1].split(/[,+]/)) tags.push(t.trim().toLowerCase());
            const NTSC = ['world', 'usa', 'u', 'us', 'japan', 'j', 'ju', 'ue', 'jue', 'ntsc', 'canada', 'korea', 'brazil'];
            const PAL = ['e', 'europe', 'pal', 'germany', 'g', 'france', 'f', 'spain', 's', 'italy', 'i', 'sweden', 'sw',
                'australia', 'a', 'uk', 'netherlands', 'nl', 'scandinavia', 'eu', 'ger', 'fra', 'spa', 'ita', 'swe', 'aus'];
            if (tags.some(t => NTSC.includes(t))) return 'ntsc';
            if (tags.some(t => PAL.includes(t))) return 'pal';
        }
        return 'ntsc';
    }

    // ---------------------------------------------------------------- power / reset
    // Power-on: everything to its initial state.
    powerOn() {
        this.ram.fill(0);
        this.ppu.powerOn();
        this.ppuBaseCycle = 0;
        this.ppuBaseDot = 0;
        this.apuCycle = 0;
        this.apu.reset(false);
        this.cpu.powerOn();
        this.updateEventCycle();
    }

    // Reset button: RAM, VRAM, palette, OAM and cartridge state survive; the
    // CPU runs its reset sequence, the PPU clears its registers.
    reset() {
        this.syncPPUTo(this.cpu.cycles);
        this.syncAPU(this.cpu.cycles + 1);
        // cartridge logic wired to the console's reset line (the CIC), e.g. multicart latches (37 / 47)
        if (this.mapper && typeof this.mapper.warmReset === 'function') this.mapper.warmReset();
        this.ppu.reset();
        this.apu.reset(true);
        this.cpu.reset();
        this.updateEventCycle();
    }

    loadROM(data, opts) {
        // FDS disk image (fwNES header or raw side): see loadFDS below
        const fdsSides = MapperFDS.parseImage(new Uint8Array(data));
        if (fdsSides) return this.loadFDS(fdsSides, opts);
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
        // MAPPER_CLASSES (iNES mapper number -> class) is defined at the end of mappers.js
        const MapperClass = MAPPER_CLASSES[mapperNum];
        if (!MapperClass) {
            console.warn(`Mapper ${mapperNum} not supported, using NROM fallback`);
        }
        this.mapper = new (MapperClass || Mapper)(this);
        // NES 2.0 submapper (0 for iNES 1.0); read by mappers that have variants (19, 85)
        this.mapper.submapper = (flags7 & 0x0C) === 0x08 ? header[8] >> 4 : 0;
        // optional explicit board revision (MMC3: 'mmc3b' | 'mmc3a' | 'mmc6'), overrides the submapper
        if (opts && opts.mapperRev) this.mapper.revOverride = String(opts.mapperRev).toLowerCase();

        // Cartridge has battery-backed PRG RAM ($6000-$7FFF) that should persist
        this.mapper.battery = !!(flags6 & 0x02);
        // NES 2.0 PRG RAM sizes in bytes (volatile / battery-backed); -1 = unknown (iNES 1.0).
        // Read by mappers whose boards differ in RAM (MMC5 battery size, VRC2 latch vs. RAM).
        const nes20 = (flags7 & 0x0C) === 0x08;
        this.mapper.prgRamSize = nes20 ? ((header[10] & 15) ? 64 << (header[10] & 15) : 0) : -1;
        this.mapper.prgNvramSize = nes20 ? ((header[10] >> 4) ? 64 << (header[10] >> 4) : 0) : -1;
        this.mapper.headerFlags6 = flags6;      // boards that read header bits 0 and 3 separately (30, 218)
        this.mapper.load(prgRom, chrRom, mirroring, fourScreen);
        // Speech chip of the Jaleco boards (18, 72, 86, 92): its sample ROM is not in the .nes file (opts.speechRom,
        // see setSpeechRom); attached before the hooks below, which it adds
        if (typeof this.mapper.setSpeechRom === 'function') this.mapper.setSpeechRom((opts && opts.speechRom) || null);
        // Optional per-instruction hook for mappers with CPU-cycle IRQ counters
        this.mapperClock = typeof this.mapper.cpuClock === 'function';
        this.cpu.romSideEffects = !!this.mapper.readSideEffects;
        this.mapperIO = typeof this.mapper.ioRead === 'function';   // optional $4018-$5FFF read hook
        // Optional expansion audio (VRC6, Sunsoft 5B): the APU adds mapper.audioOutput() to its mix
        this.apu.expAudio = typeof this.mapper.audioOutput === 'function' ? this.mapper : null;
        this.apu.expLast = 0;
        // Optional PPU A12 hook (MMC3 IRQ counter)
        this.ppu.setA12Hook(typeof this.mapper.a12Rise === 'function' ? this.mapper : null);
        // Optional PPU fetch hooks (MMC5: nametables, ExRAM, CHR sets, scanline IRQ)
        this.ppu.setExtHook(typeof this.mapper.ntFetch === 'function' ? this.mapper : null);
        // Optional PPU address bus hook outside rendering (mapper 96: CHR latch on nametable addresses)
        this.ppu.setAddrHook(typeof this.mapper.ppuAddr === 'function' ? this.mapper : null);
        // Optional readable registers in $4020-$5FFF (MMC5): readLow(addr) returns the value or -1 (open bus)
        this.mapperReadLow = typeof this.mapper.readLow === 'function';
        this.mapperRegs6000 = !!this.mapper.regs6000;
        // Optional mapper nametable memory (N163 CHR-ROM nametables, see PPU.setNametableMemory)
        this.ppu.setNametableMemory(this.mapper.ntMem || null);
        const name = opts && opts.name;
        this.setRegion(opts && opts.region && opts.region !== 'auto' ? opts.region : this.detectRegion(header, name));
        this.powerOn();

        return {
            prgSize: prgSize,
            chrSize: chrSize,
            mapper: mapperNum,
            region: this.region,
            mirroring: mirroring === 4 ? 'Four-screen' : mirroring ? 'Vertical' : 'Horizontal'
        };
    }

    // ---------------------------------------------------------------- Famicom Disk System
    // The RAM adapter is MapperFDS (mappers.js, key 20). The BIOS is not part of
    // the emulator: setFdsBios(bytes) must be called before loading an FDS image.
    setFdsBios(bytes) {
        const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        if (b.length !== 8192) throw new Error(`FDS BIOS must be 8192 bytes, got ${b.length}`);
        this.fdsBios = b.slice();
    }

    loadFDS(sides, opts) {
        if (!this.fdsBios) {
            const err = new Error('FDS image needs the FDS BIOS (8 KB): call setFdsBios() first');
            err.code = 'FDS_BIOS_MISSING';
            throw err;
        }
        this.mapper = new MAPPER_CLASSES[20](this);
        this.mapper.loadDisk(this.fdsBios, sides);
        this.mapperClock = true;
        this.cpu.romSideEffects = true;     // the PRG RAM goes up to $DFFF and every access counts (refresh watchdog)
        this.mapperIO = true;
        this.apu.expAudio = typeof this.mapper.audioOutput === 'function' ? this.mapper : null;
        this.apu.expLast = 0;
        this.ppu.setA12Hook(null);
        // Clear the hooks a previously loaded cartridge (MMC5, N163) may have set
        this.ppu.setExtHook(null);
        this.ppu.setAddrHook(null);
        this.mapperReadLow = false;
        this.mapperRegs6000 = false;
        this.ppu.setNametableMemory(null);
        // The FDS was only sold in Japan (NTSC); an explicit region choice still wins
        this.setRegion(opts && opts.region && opts.region !== 'auto' ? opts.region : 'ntsc');
        this.powerOn();
        return { prgSize: 0, chrSize: 0, mapper: 20, region: this.region, mirroring: 'FDS', fds: true, sides: sides.length };
    }

    // ---------------------------------------------------------------- uPD7755C/7756C speech ROM
    // Mappers 18, 72, 86 and 92 may carry the NEC ADPCM speech chip (Upd7756 in mappers2.js), whose samples are in
    // its internal mask ROM - not part of the .nes file. loadROM(data, { speechRom }) attaches it at load;
    // setSpeechRom(bytes | null) attaches / removes it while the game runs (the chip restarts idle).
    // Without it the chip stays idle and silent. Returns false if the loaded board has no such chip.
    hasSpeechChip() { return !!(this.mapper && typeof this.mapper.setSpeechRom === 'function'); }
    setSpeechRom(bytes) {
        if (!this.hasSpeechChip()) return false;
        const apu = this.apu;
        this.mapper.setSpeechRom(bytes ? (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)) : null);
        // the ROM decides whether the board has an audio output (and on 86 a clock hook)
        this.mapperClock = typeof this.mapper.cpuClock === 'function';
        const old = apu.expAudio ? apu.expLast : 0;
        apu.expAudio = typeof this.mapper.audioOutput === 'function' ? this.mapper : null;
        const now = apu.expAudio ? apu.expAudio.audioOutput() : 0;
        if (now !== old) apu.addDelta(now - old);
        apu.expLast = now;
        this.updateApuEventCycle();
        return true;
    }

    // ---------------------------------------------------------------- Datach barcode reader (mapper 157)
    // inputBarcode(digits): an EAN-13 / EAN-8 code (string of 13 or 8 digits with a valid check digit) is
    // swiped through the reader now; false if the board has no reader or the code is invalid.
    hasBarcodeReader() { return !!(this.mapper && typeof this.mapper.inputBarcode === 'function'); }
    // 12 digits are UPC-A; kind 'upce' reads 8 digits as UPC-E instead of EAN-8.
    inputBarcode(digits, kind) { return this.hasBarcodeReader() ? this.mapper.inputBarcode(String(digits), kind) : false; }

    isFDS() { return this.mapper instanceof MapperFDS; }
    fdsSideCount() { return this.isFDS() ? this.mapper.sideCount() : 0; }
    fdsCurrentSide() { return this.isFDS() ? this.mapper.currentSide() : -1; }   // -1: no disk (ejected / swapping)
    fdsEject() { if (this.isFDS()) this.mapper.eject(); }
    // Inserts side n (0 = disk 1 side A, 1 = side B, ...); a disk that is in is ejected first
    // and the new side goes in about half a second later, so the game notices the swap.
    fdsInsert(n) { return this.isFDS() ? this.mapper.insert(n) : false; }
    fdsWriteCount() { return this.isFDS() ? this.mapper.diskWrites : 0; }
    // Current disk contents as an .fds file (fwNES header), or null
    getDiskData() { return this.isFDS() ? this.mapper.getDiskImage() : null; }
    // Written disk data as a compact JSON-able diff against the loaded image (null: unchanged)
    getDiskChanges() { return this.isFDS() ? this.mapper.getDiskChanges() : null; }
    setDiskChanges(diff) { return this.isFDS() ? this.mapper.setDiskChanges(diff) : false; }
    // Replaces the disk contents with an .fds image of the same disk (e.g. an exported one); false if it does
    // not fit (other side count, or more data than the loaded image has room for)
    setDiskData(data) {
        if (!this.isFDS()) return false;
        const sides = MapperFDS.parseImage(data instanceof Uint8Array ? data : new Uint8Array(data));
        return !!sides && this.mapper.setDiskImage(sides);
    }

    // ---------------------------------------------------------------- PPU / APU catch-up
    // PPU dot count that corresponds to the start of CPU cycle c
    dotFor(c) {
        const d = c - this.ppuBaseCycle;
        // PAL: floor(d * 16 / 5) = 3d + floor(d / 5); integer math keeps the
        // PPU's dot counters small-integer typed (Math.floor made them doubles
        // and cost ~25 % speed). d stays < 2^31: stepFrame() rebases.
        return this.ppuBaseDot + (this.pal ? d * 3 + (((d + this.alignment) / 5) | 0) : d * 3);
    }

    // The same for a write in CPU cycle c: 2 master clocks later
    dotForWrite(c) {
        const d = c - this.ppuBaseCycle;
        return this.ppuBaseDot + (this.pal ? d * 3 + (((d + this.alignment + 2) / 5) | 0) : d * 3 + ((this.alignment + 2) >> 2));
    }

    // First CPU cycle c with dotFor(c) >= dot, or a little earlier
    cycleForDot(dot) {
        const d = dot - this.ppuBaseDot;
        return this.ppuBaseCycle + (this.pal ? (((d * 5 - this.alignment) / 16) | 0) : ((d / 3) | 0));   // d >= 0, < 2^31 (see stepFrame)
    }

    updateEventCycle() {
        const ppu = this.ppu;
        this.eventCycle = this.cycleForDot(ppu.dotClock + ppu.dotsToNextEvent());
        this.updateApuEventCycle();
    }

    // apuEventCycle: the first interrupt poll at which the APU may have raised
    // an IRQ (its next frame-sequencer step, see apu.stepsToFrameEvent()); the
    // CPU catches the APU up at polls from there on only. With a cpuClock
    // mapper every poll catches up (mapper IRQs). A register write can only
    // move the frame sequencer's next IRQ later, so the value stays valid (or
    // early) until the next syncAPU().
    updateApuEventCycle() {
        this.apuEventCycle = this.mapperClock ? 0 : this.apuCycle + this.apu.stepsToFrameEvent();
    }

    // Run the PPU up to the start of CPU cycle c.
    syncPPUTo(c) {
        const n = this.dotFor(c) - this.ppu.dotClock;
        if (n > 0) this.ppu.run(n);
        this.updateEventCycle();
    }

    // Run the PPU up to the CPU cycle of the current bus access.
    syncPPU() {
        const n = this.dotFor(this.cpu.cycles) - this.ppu.dotClock;
        if (n > 0) this.ppu.run(n);
    }

    // Run the PPU up to the point at which a write of the current CPU cycle takes effect.
    syncPPUWrite() {
        const n = this.dotForWrite(this.cpu.cycles) - this.ppu.dotClock;
        if (n > 0) this.ppu.run(n);
    }

    // Sync the PPU if an event is due by CPU cycle c (interrupt checks).
    syncEvents(c) {
        if (c >= this.eventCycle) this.syncPPUTo(c);
    }

    // Step the APU - and a mapper with a cpuClock hook - for all CPU cycles < c.
    // The mapper's tick of a cycle runs just before the APU's step of that
    // cycle (which samples the mapper's audio level); apuCycle already counts
    // the cycle being ticked, so a mapper can read the absolute time from it.
    syncAPU(c) {
        const apu = this.apu;
        let k = this.apuCycle;
        if (this.mapperClock) {
            const mapper = this.mapper;
            while (k < c) { this.apuCycle = ++k; mapper.cpuClock(1); apu.step(); }
        } else if (k < c) {
            apu.stepMany(c - k);        // = c - k calls of apu.step()
            k = c;
        }
        this.apuCycle = k;
        this.updateApuEventCycle();
    }

    // ---------------------------------------------------------------- DMC DMA
    // DMC DMA contract (for js/apu.js):
    //   nes.scheduleDmcDma(cycle, addr): the DMC reader wants the bus from
    //     absolute CPU cycle `cycle` on (e.g. the cycle on which its sample
    //     buffer becomes empty) to fetch `addr`. Pass cycle = Infinity to cancel.
    //     The CPU halts on its first read cycle >= cycle: halt cycle, dummy
    //     cycle, an alignment cycle if needed (the DMA read is on a get =
    //     odd cycle), then the DMA read; the halted read is repeated on each of
    //     these cycles (side effects on $2007 / $4016 / $4015 as on hardware).
    //     Inside an OAM DMA the DMC read takes 2 cycles.
    //   apu.dmcDmaDone(value, cycle) is then called with the fetched byte and
    //     the CPU cycle of the DMA read; the APU has been stepped for all
    //     cycles < cycle at that moment.
    //   The APU is stepped lazily (at register accesses and interrupt polls),
    //   so it should schedule *ahead*: e.g. when the sample buffer is filled,
    //   predict the cycle at which the output unit will empty it again, and on
    //   a $4015 enable with an empty buffer schedule for the proper cycle. A
    //   cycle already in the past halts the CPU on its next read.
    //   During an OAM DMA the DMC halt/dummy cycles overlap OAM cycles; the
    //   DMC read takes the first get cycle >= cycle + 2 (see cpu.oamDma).
    scheduleDmcDma(cycle, addr) {
        this.cpu.dmcDmaAt = cycle;
        this.cpu.dmcDmaAddr = addr & 0xFFFF;
    }

    dmcDmaDone(value, cycle) {
        this.syncAPU(cycle);
        if (this.apu.dmcDmaDone) this.apu.dmcDmaDone(value, cycle);
    }

    // ---------------------------------------------------------------- CPU bus
    cpuRead(addr) {
        if (addr < 0x2000) {
            return this.ram[addr & 0x7FF];
        } else if (addr >= 0x6000) {
            return this.mapper.cpuRead(addr);
        } else if (addr < 0x4000) {
            // A register read can only cancel or delay PPU events (NMI
            // suppression), so eventCycle stays valid (possibly early).
            this.syncPPU();
            return this.ppu.readRegister(0x2000 + (addr & 7));
        } else if (addr < 0x4018) {
            this.syncAPU(this.cpu.cycles + 1);
            if (addr === 0x4015) {
                // bit 5 is not driven
                return (this.apu.readStatus() & 0xDF) | (this.cpu.bus & 0x20);
            } else if (addr === 0x4016) {
                return (this.cpu.bus & 0xE0) | this.controller1.read();
            } else if (addr === 0x4017) {
                return (this.cpu.bus & 0xE0) | this.controller2.read();
            }
        } else if (this.mapperIO) {
            if (this.mapperClock) this.syncAPU(this.cpu.cycles + 1);
            return this.mapper.ioRead(addr);   // $4018-$5FFF (FDS registers)
        } else if (addr >= 0x4020 && this.mapperReadLow) {
            if (this.mapperClock) this.syncAPU(this.cpu.cycles + 1);
            const v = this.mapper.readLow(addr);
            if (v >= 0) return v;
        }
        // Write-only / unmapped: open bus (last value on the data bus)
        return this.cpu.bus;
    }

    cpuWrite(addr, val) {
        if (addr < 0x2000) {
            this.ram[addr & 0x7FF] = val;
        } else if (addr >= 0x4020) {
            // Bank switches / mirroring changes / IRQ registers act at the write cycle
            if (addr >= 0x8000 || addr < 0x6000) {
                if (this.mapperClock) this.syncAPU(this.cpu.cycles + 1);
                this.syncPPUWrite();
                this.mapper.cpuWrite(addr, val);
                this.updateEventCycle();
            } else if (this.mapperRegs6000) {
                // Registers (not RAM) at $6000-$7FFF: the same catch-up as above
                if (this.mapperClock) this.syncAPU(this.cpu.cycles + 1);
                this.syncPPUWrite();
                this.mapper.cpuWrite(addr, val);
                this.updateEventCycle();
            } else {
                this.mapper.cpuWrite(addr, val);
            }
        } else if (addr < 0x4000) {
            this.syncPPUWrite();
            this.ppu.writeRegister(0x2000 + (addr & 7), val);
            this.updateEventCycle();
        } else if (addr === 0x4014) {
            // OAM DMA: runs before the next CPU read cycle (cpu.oamDma)
            this.cpu.oamDmaPage = val;
            this.syncPPUWrite();
        } else if (addr === 0x4016) {
            this.syncAPU(this.cpu.cycles + 1);
            this.controller1.write(val);
            this.controller2.write(val);
        } else if (addr < 0x4018) {
            this.syncAPU(this.cpu.cycles + 1);
            this.apu.writeRegister(addr, val);
        }
    }

    // ---------------------------------------------------------------- frame loop
    // Runs until the PPU completes a frame (start of vblank, scanline 241)
    // and returns the frame buffer.
    stepFrame() {
        const cpu = this.cpu, ppu = this.ppu;
        ppu.frameReady = false;
        const limit = cpu.cycles + 60000;
        // Keep dotFor()'s cycle delta small (its PAL path uses 32-bit `| 0`);
        // the base moves by a multiple of 5 cycles, so it stays exact.
        if (cpu.cycles - this.ppuBaseCycle > 0x10000000) {
            this.syncPPUTo(cpu.cycles);    // ppu.dotClock >= the new base dot (cycleForDot needs d >= 0)
            const d = Math.floor((cpu.cycles - this.ppuBaseCycle) / 5) * 5;
            this.ppuBaseDot = this.dotFor(this.ppuBaseCycle + d);
            this.ppuBaseCycle += d;
        }

        // Mapper IRQ counters and expansion audio are clocked per CPU cycle by syncAPU()
        while (!ppu.frameReady && cpu.cycles < limit) cpu.step();
        ppu.frameReady = false;
        // The APU as far as every poll used to step it (up to the last one)
        if (this.apuCycle < cpu.lastPoll) this.syncAPU(cpu.lastPoll);

        return ppu.frameBuffer;
    }

    // ---------------------------------------------------------------- save states
    saveState() {
        return {
            ram: stateArray(this.ram),
            cpu: this.cpu.saveState(),
            ppu: this.ppu.saveState(),
            apu: this.apu.saveState(),
            mapper: this.mapper && this.mapper.saveState ? this.mapper.saveState() : null,
            timing: {
                region: this.region, apuCycle: this.apuCycle,
                ppuBaseCycle: this.ppuBaseCycle, ppuBaseDot: this.ppuBaseDot, alignment: this.alignment
            }
        };
    }

    // The same state as saveState(), but with typed-array copies instead of plain arrays (see STATE_SNAPSHOT
    // in mappers.js): several times faster, meant for frequent in-memory snapshots (rewind), not for JSON.
    // loadState() takes both forms. A mapper that still returns plain arrays simply stays on the slow path.
    saveSnapshot() {
        STATE_SNAPSHOT.raw = true;
        try {
            return this.saveState();
        } finally {
            STATE_SNAPSHOT.raw = false;
        }
    }

    loadState(state) {
        if (!state) return;
        this.ram.set(state.ram);
        this.cpu.loadState(state.cpu);
        this.ppu.loadState(state.ppu);
        this.apu.loadState(state.apu);
        if (this.mapper && this.mapper.loadState && state.mapper) {
            this.mapper.loadState(state.mapper);
            this.apu.resyncOutput();      // the APU was resynchronised before the mapper (expansion level) was loaded
        }
        const t = state.timing;
        if (t) {
            if (t.region && t.region !== this.region) this.setRegion(t.region);
            this.apuCycle = t.apuCycle;
            this.ppuBaseCycle = t.ppuBaseCycle;
            this.ppuBaseDot = t.ppuBaseDot;
            if (typeof t.alignment === 'number' && t.alignment >= 0 && t.alignment <= 3) this.alignment = t.alignment | 0;
        } else {
            // Old state without timing: restart the lazy clocks at the CPU's position
            this.apuCycle = this.cpu.cycles;
            this.ppuBaseCycle = this.cpu.cycles;
            this.ppuBaseDot = this.ppu.dotClock;
        }
        this.updateEventCycle();
    }
}
