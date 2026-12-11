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

`golden.json` is the current reference. `golden-original.json` was recorded from `backup/index.original.html`
(only comparable with `--src html`). Hashes depend on the emulated behaviour, so intentional behaviour
changes (bug fixes) require re-recording.

Other tools: `node tools/mapper-selftest.js` (mapper spec + differential test against `mappers.orig.js`),
`node tools/ui-selftest.js` (front-end logic with a fake core), `node tools/audio-dump.js --rom <file.nes> --out x.wav`.
