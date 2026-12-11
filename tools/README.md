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
- Extras: `--frames N` (default 600), `--rom <substring>` to filter ROMs.

The ROM file name is passed to `loadROM` (region auto-detection as in the front end): `DuckTales (Europe).nes` runs as
PAL (NES 2.0 header byte 12), the other four as NTSC; the benchmark's DuckTales fps are therefore PAL frames (312 lines).
`golden.json` is the current reference. `golden-original.json` was recorded from `backup/index.original.html`
(only comparable with `--src html`). Hashes depend on the emulated behaviour, so intentional behaviour
changes (bug fixes) require re-recording.

Other tools: `node tools/mapper-selftest.js` (mapper spec + differential test against `mappers.orig.js`),
`node tools/ui-selftest.js` (front-end logic with a fake core), `node tools/audio-dump.js --rom <file.nes> --out x.wav`.

## Mapper self-test coverage for the added mappers (10, 21-26, 69)
`node tools/mapper-selftest.js` also contains synthetic, spec-driven tests (fake ROMs with random bytes, expectations
written out independently of the implementation) for MMC4 (10), VRC2/VRC4 (21/22/23/25, every address-line variant),
VRC6 (24/26) and Sunsoft FME-7 (69): PRG/CHR mapping per register and mode (incl. VRC6 CHR modes 1-3), mirroring, PRG RAM, non-power-of-two bank
counts, IRQ timing in exact CPU cycles (VRC cycle mode `256-latch`, scanline mode `ceil(341*(256-latch)/3)`, FME-7 `N+1`),
acknowledge/enable semantics, VRC6 audio (pulse duty/period/digitized/halt/frequency scale, sawtooth sequence, linear mix), Sunsoft 5B audio (tone period/toggle, mixer enables, 3 dB volume table, noise LFSR), expansion-audio savestates (also loading states without audio), and savestate round trips / foreign-state rejection.
Mapper 22 can additionally be checked with the public test ROM (not in the repo):
`node tools/headless.js --rom-dir <test-roms/suite/m22chrbankingtest> --dump-frame 200 --out <dir> --fb-format abgr`
shows the CHR bank number currently mapped at $0400 (frame 200 -> 012, frame 600 -> 037, i.e. the VRC2a `>> 1`).
Known gaps: Sunsoft 5B envelope generator, VRC6 CHR-ROM nametables ($B003 bit 5) and mode-dependent VRC6 mirroring, VRC2 1-bit $6000 latch (plain RAM instead), MMC5. Expansion audio (VRC6, Sunsoft 5B tone + noise) uses the optional mapper hooks `audioClock(cpuCycles)` / `audioOutput()`, mixed in `APU.step()`.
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
Other options: `--manifest`, `--baseline <file>`, `--strict` (exit 1 if anything is not PASS), `--frames <n>` (override all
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
  hash that was checked by eye to a verdict (only used for `ppu_read_buffer`, whose font is DTE-compressed and not ASCII).

ROMs are loaded with `nes.loadROM(buffer, {region: entry.region || 'auto', name: <file name>})`, so the manifest's
`"region": "pal"` forces PAL and everything else is auto-detected (NES 2.0 byte 12, iNES byte 9, then name tags such as
`(E)`/`(Europe)`/`PAL`). The core's PAL timing covers PPU/CPU (312 lines, 16/5 dots per cycle) and APU (`apu.setRegion('pal')`:
frame-sequencer steps, noise/DMC period tables, 1662607 Hz resampling clock); all `pal_apu_tests` pass. A manifest entry with `"expectedFail": "<reason>"` reports a FAIL as
`XFAIL` (and a PASS as `XPASS`); used for the MMC3 revisions the core does not emulate (`6-MMC6`, `6-MMC3_alt`,
`5.MMC3_rev_A`; the core is a Sharp MMC3 with A12-driven IRQ). `--strict` accepts PASS and XFAIL. Skipped on purpose (see `skipped` in the manifest): demos / visual-only
ROMs, ROMs for unsupported mappers (MMC5, FDS, VRC...), interactive `read_joy3/test_buttons`, older duplicates of the CPU
tests (`instr_test-v3`, `nes_instr_test`, `blargg_nes_cpu_test5`) and the combined multi-test ROMs whose `rom_singles` are run
instead. Note: `power_up_palette` tests values of the author's console, the `5/6` MMC3 pairs are revision-exclusive (at
most one can pass), and `oam_stress`/`oam_read` pass on hardware only for some CPU/PPU alignments.
