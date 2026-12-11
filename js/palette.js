// ============================================================================
// NES Emulator - HTML5/JavaScript Implementation
// Mappers: 0, 1, 2, 3, 4, 7, 9, 66, 71
// ============================================================================

// NES color palette (2C02 NTSC palette)
const PALETTE = [
    0x666666, 0x002A88, 0x1412A7, 0x3B00A4, 0x5C007E, 0x6E0040, 0x6C0600, 0x561D00,
    0x333500, 0x0B4800, 0x005200, 0x004F08, 0x00404D, 0x000000, 0x000000, 0x000000,
    0xADADAD, 0x155FD9, 0x4240FF, 0x7527FE, 0xA01ACC, 0xB71E7B, 0xB53120, 0x994E00,
    0x6B6D00, 0x388700, 0x0C9300, 0x008F32, 0x007C8D, 0x000000, 0x000000, 0x000000,
    0xFFFEFF, 0x64B0FF, 0x9290FF, 0xC676FF, 0xF36AFF, 0xFE6ECC, 0xFE8170, 0xEA9E22,
    0xBCBE00, 0x88D800, 0x5CE430, 0x45E082, 0x48CDDE, 0x4F4F4F, 0x000000, 0x000000,
    0xFFFEFF, 0xC0DFFF, 0xD3D2FF, 0xE8C8FF, 0xFBC2FF, 0xFEC4EA, 0xFECCC5, 0xF7D8A5,
    0xE4E594, 0xCFEF96, 0xBDF4AB, 0xB3F3CC, 0xB5EBF2, 0xB8B8B8, 0x000000, 0x000000
];

// Same palette pre-converted to canvas byte order (little-endian 0xFFBBGGRR),
// so the PPU framebuffer can be copied straight into ImageData.
const PALETTE_ABGR = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
    const c = PALETTE[i];
    PALETTE_ABGR[i] = 0xFF000000 | ((c & 0xFF) << 16) | (c & 0xFF00) | ((c >> 16) & 0xFF);
}

// Colour-emphasis variants: index = (emphasisBits << 6) | colour, where
// emphasisBits is PPUMASK bits 5-7 (R, G, B on NTSC). Each emphasised
// channel attenuates the other two. Columns $xE/$xF (black) are unaffected.
const PALETTE_ABGR_EMPH = new Uint32Array(512);
for (let e = 0; e < 8; e++) {
    for (let i = 0; i < 64; i++) {
        const c = PALETTE[i];
        let r = (c >> 16) & 0xFF, g = (c >> 8) & 0xFF, b = c & 0xFF;
        if ((i & 0x0E) !== 0x0E) {
            if (e & 1) { g *= 0.816; b *= 0.816; }
            if (e & 2) { r *= 0.816; b *= 0.816; }
            if (e & 4) { r *= 0.816; g *= 0.816; }
        }
        PALETTE_ABGR_EMPH[(e << 6) | i] = (0xFF000000 | (Math.round(b) << 16) | (Math.round(g) << 8) | Math.round(r)) >>> 0;
    }
}
