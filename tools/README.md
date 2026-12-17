# Headless test harness

No dependencies, needs Node. Run from the project root. By default it loads `js/palette.js ... js/nes.js`
(not `js/main.js`) into a `vm` context and runs every `*.nes` in the project root (or `--rom-dir <dir>` / env `NES_ROM_DIR`).
Each ROM runs 600 frames with scripted input (Start at frames 120-125, 240-245, 360-365; Right+A held 400-600).

- Check against golden hashes (exit code != 0 on mismatch):
  `node tools/headless.js --check tools/golden.json`
- Record new hashes (framebuffer at frames 60/180/300/450/600, RAM, audio ring buffer):
  `node tools/headless.js --record tools/golden-new.json`
- Benchmark (300 warm-up frames, then 1800 timed frames; prints emulated fps per ROM):
  `node tools/headless.js --bench`
- Dump a frame as BMP for each ROM:
  `node tools/headless.js --dump-frame 600 --out tools/frames [--fb-format rgb|abgr]`
  (`abgr` = 0xFFBBGGRR words, the current format — pass `--fb-format abgr`; `rgb` = 0xFFRRGGBB, only for the original.)
- Run against an HTML file with an inline script (e.g. the original):
  `node tools/headless.js --src html backup/index.original.html --check tools/golden-original.json`
- FDS images: `--fds-bios <file>` (env `NES_FDS_BIOS`, 8 KB, not in the repo). Without it `.fds` files in the ROM
  directory are skipped. Dump example:
  `node tools/headless.js --rom-dir <dir> --fds-bios <bios> --dump-frame N --out <dir> --fb-format abgr`
- Speech chip of mappers 18 / 86: `--speech-rom <file>` (env `NES_SPEECH_ROM`, the uPD7755C/7756C sample ROM, not in
  the repo) is attached to every ROM of those mappers; without it the chip stays silent.
- Extras: `--frames N` (default 600), `--rom <substring>` to filter ROMs.

The ROM file name is passed to `loadROM` (region auto-detection as in the front end): `DuckTales (Europe).nes` runs as
PAL (NES 2.0 header byte 12), the other four as NTSC; the benchmark's DuckTales fps are therefore PAL frames (312 lines).
`golden.json` is the current reference. `golden-original.json` was recorded from `backup/index.original.html`
(only comparable with `--src html`). Hashes depend on the emulated behaviour, so intentional behaviour
changes (bug fixes) require re-recording.

Other tools: `node tools/mapper-selftest.js` (mapper spec + differential test against `mappers.orig.js`),
`node tools/ui-selftest.js` (front-end logic with a fake core), `node tools/audio-dump.js --rom <file.nes> --out x.wav`,
`node tools/expaudio-selftest.js` (VRC6 / Sunsoft 5B audio end to end), `node tools/mmc5-selftest.js` (MMC5 banks,
rendering, IRQ, audio), `node tools/n163-vrc7-selftest.js` (N163 / VRC7 spec tests), `node tools/fds-selftest.js`
(FDS registers, timer IRQ, disk format, audio; `--fds-bios <file>` adds an end-to-end boot with a real BIOS).

## Mapper self-test coverage for the added mappers (10, 21-26, 69)
`node tools/mapper-selftest.js` also contains synthetic, spec-driven tests (fake ROMs with random bytes, expectations
written out independently of the implementation) for MMC4 (10), VRC2/VRC4 (21/22/23/25, every address-line variant),
VRC6 (24/26) and Sunsoft FME-7 (69): PRG/CHR mapping per register and mode (incl. VRC6 CHR modes 1-3), mirroring, PRG RAM, non-power-of-two bank
counts, IRQ timing in exact CPU cycles (VRC cycle mode `256-latch`, scanline mode `ceil(341*(256-latch)/3)`, FME-7 `N+1`),
acknowledge/enable semantics, VRC6 audio (pulse duty/period/digitized/halt/frequency scale, sawtooth sequence, linear mix), Sunsoft 5B audio (tone period/toggle, mixer enables, noise LFSR, envelope shapes, 5-bit 1.5 dB volume table with the 4-bit fixed volume V as level 2V+1), expansion-audio savestates (also loading states without audio), and savestate round trips / foreign-state rejection.
Mapper 22 can additionally be checked with the public test ROM (not in the repo):
`node tools/headless.js --rom-dir <test-roms/suite/m22chrbankingtest> --dump-frame 200 --out <dir> --fb-format abgr`
shows the CHR bank number currently mapped at $0400 (frame 200 -> 012, frame 600 -> 037, i.e. the VRC2a `>> 1`).
Audio notes: VRC6 pulse duty counts down 15..0 and the saw divider is free-running. Sunsoft 5B, MMC5, Namco 163, VRC7 and FDS audio use the optional mapper hooks described below; the APU mixes `audioOutput()` of the mapper (`apu.expAudio`).

Known gaps:
- VRC2/VRC4: mapper 23/25 without a NES 2.0 submapper are treated as VRC4 with RAM (no latch); disabled PRG RAM reads 0 instead of open bus.
- MMC5: the MMC5A registers (timer $5209/$520A, pins CL3/SL3 in $5207/$5208, device window $5800-$5BFF) follow the wiki, there is no test ROM for them; nothing is attached to the pins (`extPins` = outside level, 0) or to the window (open bus); no reset detection; ExRAM writes in modes 0/1 are accepted at any time; PRG RAM is always the 64K superset (the header only sets how much of it the battery keeps).
- N163: default mixing level 12 dB (submappers 0/1). The channels are output one after the other (15 CPU cycles each) like on the chip, so 7 and 8 channels have its audible switching whine (17.0 / 14.9 kHz).
- VRC7: the core follows emu2413 (tables, envelope counter patterns, damp state, test register); the channels are output one after the other in the slot order of Nuked-OPLL, but all operators are computed at the start of the sample; register write delays and the DAC resolution are not modelled, and the mixing level against the 2A03 is our own choice.
- FDS: spin-up time (50000 CPU cycles) and head return speed (16 cycles per byte) are taken from other emulators, no measurement is documented; the refresh watchdog only raises its IRQ, PRG RAM never loses data; $4083 bit 7 speeds up both envelopes (the wiki leaves open which, and other emulators stop them); $4025 bit 5 = 0 has no effect; $4091 and $4093-$4097 are not readable.

## Optional mapper hooks
- `ntHigh`: with mirroring 5, offset in `ntMem` of 4 KB of separate RAM at PPU $3000-$3FFF instead of the mirror of $2000-$2EFF (mappers 30 four-screen, 111); only $2007 reaches it.
- `headerFlags6`: set by the core before `load()` to the iNES flags 6 byte, for boards that read header bits 0 and 3 separately (30, 218).
- `mappers4-selftest.js`: mappers 28, 30, 31, 111, 218 (js/mappers4.js), including the flash chip.
- `test-roms/suite/other/test28.nes` (mapper 28, not in the manifest) stops in its pre-check with "Fail! 2". In 32 KB mode the check writes $FF to the outer bank register over a ROM byte of $00 and then wants the first bank at $8000 and the last bank at $C000 at the same time. Both halves switch together in that mode, so neither behaviour passes: without a bus conflict (wiki, this emulator) it fails check 2, with one it fails check 3. Probably a flaw of the test or an older board revision; not settled without its source or real hardware. With the pre-check skipped the program starts and shows the right banks for mode $00 / outer bank $00.
- `regs6000 = true`: the mapper has registers (not RAM) at $6000-$7FFF; the core then catches up the PPU and the mapper clock before such a write, as it does for $4020-$5FFF and $8000-$FFFF.

The core probes the mapper object for these members (`nes.js` `loadROM`, `ppu.js`). A mapper implements only what it needs.

- `cpuClock(1)`: once per CPU cycle, in order, directly before `apu.step()` of the same cycle (`NES.syncAPU`; IRQ counters, expansion audio, FDS drive). The mapper is caught up like the APU: before a mapper register access (all cycles <= the access cycle) and at every interrupt poll. `readSideEffects = true` makes the CPU perform dummy reads of ROM for real (MMC5).
- Timing model in short: CPU cycle = bus access; PPU, APU and mapper are clocked up to the exact cycle/dot before anything can observe them (`NES.syncPPU` / `syncAPU`). The PPU is clocked dot by dot (`PPU.dot()`): background fetches at dots 1/3/5/7 of each 8-dot group, one pixel per dot, secondary OAM clear (1-64), the sprite evaluation state machine (65-256, OAMADDR as its counter, overflow bug included), sprite fetches at 257-320, the unused nametable fetches at 337/339. A12 follows every fetch (`a12Set`; the mapper gets a filtered rise 2 dots after the address dot - a calibration of the CPU/PPU alignment against mmc3_test). `PPU.run()` has loops of its own for the visible dots and the empty vblank dots; `boards-selftest.js` checks them against clocking every dot through `dot()`. Two optional console quirks: `NES.setAlignment(0..3)` - the phase of the CPU and PPU clock dividers in master clocks; reads and interrupt polls see the PPU at that phase, writes 2 master clocks later, which on NTSC gives two cases (0/1: same dot, the default the constants are calibrated for; 2/3: writes one dot later) - and `ppu.oamCorruption`. Whole test runs take them from the environment: `NES_ALIGNMENT=2`, `NES_OAM_CORRUPTION=1`. With alignment 2 four one-dot write-timing tests (ppu_vbl_nmi 07/08/10, vbl_nmi_timing 6) report the neighbouring result; everything else passes. With OAM corruption on, all test ROMs and golden hashes are unchanged.
- `peek(addr)`: side-effect-free read of $6000-$FFFF for the debugger, for boards whose `cpuRead` counts accesses (FDS).
- `audioClock(cycles)` / `audioOutput()`: expansion audio. `apu.expAudio` is the mapper; `audioOutput()` (0..1, one APU pulse at volume 15 ~ 0.149) is mixed as its own band-limited step. A chip with a time-multiplexed DAC (N163, VRC7) returns the level of the current slot and adds `audioMean()`, the average over all slots: the start level of the filters after a state was loaded, and the reference in the tests.
- `a12Rise()`: MMC3-style IRQ, once per filtered rising PPU A12 edge (`PPU.setA12Hook`).
- `setExtHook` (`PPU.setExtHook`, MMC5-style): `ntFetch(v, slot, line)`, `atFetch(v)`, `bgRead(addr)`, `sprRead(addr)`, `ntRead(addr)` / `ntWrite(addr, val)` for $2007 nametable access, `busRead(addr)` for every other PPU read (the unused nametable fetches; the four fetch hooks count as reads themselves - the MMC5 detects scanlines from this read pattern), and `lineIrq` (true while the CPU is synced at dot 3 of every line, where that detection takes effect).
- `readLow(addr)`: reads of $4020-$5FFF; returns the value or -1 for open bus.
- `ioRead(addr)`: reads of $4018-$5FFF (FDS registers).
- `ntMem` / `ntMap` / `ntReadOnly` with mirroring 5 (`PPU.setNametableMemory`): mapper-defined nametables. `ntMap[0..3]` (multiples of $400) selects the memory per nametable; bit n of `ntReadOnly` makes nametable n ignore writes (N163 CHR-ROM nametables).
- `batteryRam` (getter, default `prgRam`): the battery-backed RAM the front end saves (MMC5: NES 2.0 NVRAM size, else all 64 KB). `prgRamSize` / `prgNvramSize`: NES 2.0 header sizes in bytes, -1 when unknown (set before `load`, like `battery` and `submapper`).
- `batteryExtra`: extra battery RAM, saved after the battery RAM (N163 internal 128-byte RAM).
- `ppuAddr(addr)` (`PPU.setAddrHook`): the PPU address bus outside rendering - the second $2006 write, $2007 accesses before and after the increment, rendering switched off ($2001) and the vblank start (line 241, dot 1); during rendering the ext hooks above carry the fetch addresses (Oeka Kids, mapper 96, latches its CHR bank from them).
- `warmReset()`: called by `NES.reset()` (reset button) before the PPU reset, for boards whose registers react to /RESET (multicart outer banks of mappers 37 / 47).
- `boards-selftest.js`: full-core checks for VRC6 nametables (CIRAM layouts, CHR-ROM nametables through $2007 and rendering), the VRC2 latch, MMC5 battery RAM size and PCM read mode, and the VRC7 core (table values and envelope timing per emu2413).

## Coverage of the new self-tests

- `mappers3-selftest.js`: mappers 37, 47, 72, 77, 92, 96, 153, 155, 157, 207 (js/mappers3.js and their relatives in js/mappers2.js) on synthetic ROMs through the whole core: banking of every register against wiki tables, mirroring / board nametable RAM, bus conflicts, RAM enable / protect, the 37 / 47 outer banks and the reset button, LZ93D50 IRQs to the cycle, Datach 24C02 / 24C01 round trips and the barcode bit stream of known EAN-13 / EAN-8 codes, the Oeka Kids CHR latch through $2006 / $2007 and during a rendered frame (pixel by pixel), the speech chip on 72 / 92, battery saves and savestate / snapshot round trips.
- `expaudio-selftest.js`: tiny iNES images whose code sets VRC6 / Sunsoft 5B to a known period; checks the fundamental frequency against the NESdev formula (1 %), the amplitude against an APU pulse, and that a savestate load with non-zero expansion level keeps `apu.expLast` in sync.
- `mmc5-selftest.js`: mapper level (PRG/CHR modes, RAM protect, nametables, fill, ExRAM, multiplier); whole core with a fake ROM, frames compared pixel by pixel with an independent model (8x16 sets, extended attributes, fill, ExRAM nametable, sprites) plus scanline IRQ timing; audio (pulses, $5015, PCM write mode and IRQ); savestate round trips.
- `n163-vrc7-selftest.js`: Namco 163 (19) and VRC7 (85) on fake ROMs with random bytes; expectations are written from the NESdev wiki rules, not taken from the implementation.
- `fds-selftest.js`: MapperFDS with a fake 8 KB BIOS of our own bytes (no real BIOS needed); register behaviour, timer IRQ, `.fds` side to drive byte stream and back, disk writes, audio. `--fds-bios <file>` (or `NES_FDS_BIOS`) adds an end-to-end boot with the real BIOS; without it only that test is skipped.

## Test-ROM runner (`tools/testroms.js`)

Runs the public NES test-ROM collection against the core in `js/` (loaded via `tools/lib-load.js`, same as `headless.js`)
and reports PASS / FAIL / ERROR / TIMEOUT / UNKNOWN per ROM, grouped into cpu / ppu / apu / mapper / input.

    git clone --depth 1 https://github.com/christopherpow/nes-test-roms test-roms/suite   # once (keep it out of git)
    node tools/testroms.js                                  # whole suite, ~30 s
    node tools/testroms.js --filter instr_test --verbose    # substring filter, show each ROM's text output
    node tools/testroms.js --group apu --json out.json      # machine-readable results
    node tools/testroms.js --list                           # what would run (method, frame limit, notes)
    node tools/testroms.js --update-baseline                # store status per ROM in tools/testroms-baseline.json
    node tools/testroms.js --compare tools/testroms-baseline.json   # exit 1 only if a baseline PASS now fails/errors

Suite location: `--suite-dir <dir>`, env `NES_TEST_ROMS`, default `<project>/test-roms/suite` (missing -> hint + exit 2).
Other options: `--manifest`, `--baseline <file>`, `--strict` (exit 1 unless every ROM is PASS, XFAIL or SKIP), `--fds-bios <file>` (env `NES_FDS_BIOS`; FDS images without it are reported as SKIP), `--frames <n>` (override all
frame limits), `--shots <dir>` (PNG of the last frame of every UNKNOWN/TIMEOUT ROM),
`--core-root <dir>` (load `<dir>/js`, e.g. a deliberately broken copy to check that the runner notices).
`--update-baseline` together with `--filter`/`--group` only updates the selected ROMs.

Result detection (`method` in `tools/testroms.json`):

- `blargg` - the `$6000` protocol: `DE B0 61` at `$6001-$6003`, `$6000` = `$80` running / `$81` press reset / else result
  code (0 = pass), text at `$6004` (read directly from `mapper.prgRam`). On `$81` the runner waits 10 frames and calls
  `nes.reset()` once. `nes.reset()` is a warm reset like the console's reset button (RAM, VRAM, cartridge state and A/X/Y
  survive, SP -= 3, I set, PPU/APU registers reset); `nes.powerOn()` (called by `loadROM`) is the cold start.
- `nestest` - automation mode: `PC=$C000`, `P=$24`, `SP=$FD`, 7 cycles; before every instruction PC, A, X, Y, P (bits 4/5
  ignored), SP and `CYC` are compared with `nestest.log` (PPU columns ignored). Reports the first mismatching line with
  expected/actual state and the instruction before it; at the end `$02/$03` must be 0. Only `cpu.step()` is run (no PPU/APU).
- `screen` - older ROMs that print only on screen: the four nametables are decoded as ASCII tiles (these ROMs have ASCII-ordered
  CHR fonts) and searched for `PASSED` / `FAILED #n` / `Error n` / `$nn` (`$01` = pass; code meanings come from the readmes,
  stored in `codeTables`). The verdict must stay on screen unchanged for 20 frames. `crcs` entries (dmc_dma_during_read4) accept
  any of the CRCs given in the ROM source header. `info` entries are informational (UNKNOWN).
- `visual` - nothing decodable: fixed number of frames, UNKNOWN with the framebuffer hash. A manifest `known` table can map a
  hash that was checked by eye to a verdict (used for `ppu_read_buffer`, whose font is DTE-compressed and not ASCII, and for
  the `mmc5test_v2` button states and `exram/mmc5exram`). Entries without a `known` hit stay UNKNOWN.

Manifest features on top of these:

- `lineVerdict: {re, pass, count}` (screen): one line per sub-test with a mark (fdsirqtests: `O` / `X`). The first capture group
  must equal `pass` on every matching line, and at least `count` lines must be on screen; failing lines are listed in the message.
- `count: {pattern, min, max}` (screen): the ROM prints a number; the first capture group must lie in range (`max` optional).
  read_joy3 `count_errors*` use `min: 1`: zero conflicts would mean DMC DMA does not corrupt $4016 reads on this core.
- `mapperRev` (any method): passed to `loadROM` as `{mapperRev}`; see the MMC3 revisions below.
- `buttons` (any method) and `buttonsFrom: <frame>` (visual): buttons are held from the start, or only from the given frame on.

MMC3 revisions: `Mapper4.rev` is `'mmc3b'` (default, Sharp MMC3B/C, "new" IRQ: fires whenever the counter is 0), `'mmc3a'`
(NEC / Sharp MMC3A, "old" IRQ: fires only if the counter was non-zero or was reloaded via $C001) or `'mmc6'` (old IRQ plus the
MMC6's 1 KB PRG RAM at $7000-$7FFF). It is chosen by the NES 2.0 submapper (1 = MMC6, 4 = MMC3A; other values = MMC3B) and
overridden by `loadROM(.., {mapperRev})` or the manifest's `mapperRev` (`'mmc3b'|'mmc3a'|'mmc6'`). Mapper 206 always stays `mmc3b`.
The MMC3 test ROMs `6-MMC6`, `6-MMC3_alt` and `5.MMC3_rev_A` run with `mapperRev: "mmc3a"`; the revision-exclusive pairs (5/6) are both in the manifest.

ROMs are loaded with `nes.loadROM(buffer, {region: entry.region || 'auto', name: <file name>, mapperRev: entry.mapperRev})`, so the manifest's
`"region": "pal"` forces PAL and everything else is auto-detected (NES 2.0 byte 12, iNES byte 9, then name tags such as
`(E)`/`(Europe)`/`PAL`). The core's PAL timing covers PPU/CPU (312 lines, 16/5 dots per cycle) and APU (`apu.setRegion('pal')`:
frame-sequencer steps, noise/DMC period tables, 1662607 Hz resampling clock); all `pal_apu_tests` pass. A manifest entry with `"expectedFail": "<reason>"` reports a FAIL as
`XFAIL` (and a PASS as `XPASS`), for behaviour the emulator deliberately does not model. No entry uses it at the moment
(the MMC3 revisions are selected with `mapperRev` instead). `--strict` accepts PASS, XFAIL and SKIP. Skipped on purpose (see `skipped` in the manifest): demos / visual-only
ROMs, ROMs for unsupported mappers or peripherals (see `skipped`; the MMC5 and FDS test ROMs are run), interactive `read_joy3/test_buttons`, older duplicates of the CPU
tests (`instr_test-v3`, `nes_instr_test`, `blargg_nes_cpu_test5`) and the combined multi-test ROMs whose `rom_singles` are run
instead.

Note: `power_up_palette`, `oam_stress` and `oam_read` are PASS in `testroms-baseline.json`. The manifest notes say that
`power_up_palette` tests values of the author's console and that `oam_stress`/`oam_read` pass on hardware only for some
CPU/PPU alignments. The four `dmc_tests` ROMs show nothing and always end with the same beep; they are judged by
method `dmcwave` (the runner records the DMC's output steps and `$4011` marker writes and compares the counts with
the test author's description). `mmc5test/mmc5test.nes` has no documentation; its known screen was derived from the
ROM's own code (split at line 160), not from a reference image. `mmc5test_v2` (4 button states) and `exram/mmc5exram.nes` are judged by eye-checked
frame hashes (`known`). The `5/6` MMC3 pairs are revision-exclusive (at most one can pass).

`node tools/snapshot-selftest.js` checks for every mapper and the FDS that the fast snapshot path (`nes.saveSnapshot` plus the rewind buffer in `js/rewind.js`) restores the same state as `saveState`/JSON. `tools/ui-selftest.js` also covers save slots and migration of the old single save, state import validation, key/gamepad binding, fast-forward/rewind pacing and display settings.
