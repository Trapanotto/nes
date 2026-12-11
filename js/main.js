// ============================================================================
// Main application: browser UI glue
// ROM loading, frame pacing, input (keyboard / touch / gamepad), save states,
// battery saves and status messages. Plain functions, no framework.
// ============================================================================

const DEFAULT_FRAME_RATE = 60.0988;      // NTSC frames per second, fallback when the core reports none
const MAX_FRAME_DELTA_MS = 100;          // clamp so a background tab cannot cause a burst
const MAX_FRAMES_PER_CALLBACK = 3;
const SRAM_CHECK_INTERVAL_MS = 2000;
const SRAM_SIZE = 8192;
const FDS_BIOS_SIZE = 8192;              // Famicom Disk System BIOS, supplied by the user
const FDS_BIOS_KEY = 'nes_fds_bios';     // localStorage key of the BIOS (base64)

// NES button bit indices
const BTN = { A: 0, B: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7 };

// Player index: 0 = player 1 (controller1), 1 = player 2 (controller2)
const P1 = 0;
const P2 = 1;
const PLAYER_COUNT = 2;

const KEY_MAP = {
    KeyX: BTN.A,
    KeyZ: BTN.B,
    ShiftLeft: BTN.SELECT,
    ShiftRight: BTN.SELECT,
    Enter: BTN.START,
    ArrowUp: BTN.UP,
    ArrowDown: BTN.DOWN,
    ArrowLeft: BTN.LEFT,
    ArrowRight: BTN.RIGHT
};

// Player 2 keyboard keys (must not collide with KEY_MAP or the action keys)
const KEY_MAP_P2 = {
    KeyI: BTN.UP,
    KeyK: BTN.DOWN,
    KeyJ: BTN.LEFT,
    KeyL: BTN.RIGHT,
    KeyG: BTN.B,
    KeyH: BTN.A,
    KeyY: BTN.SELECT,
    KeyT: BTN.START
};

const TOUCH_MAP = {
    'btn-up': BTN.UP,
    'btn-down': BTN.DOWN,
    'btn-left': BTN.LEFT,
    'btn-right': BTN.RIGHT,
    'btn-a': BTN.A,
    'btn-b': BTN.B,
    'btn-select': BTN.SELECT,
    'btn-start': BTN.START
};

// Standard Gamepad mapping: [button index, NES bit]
const PAD_BUTTON_MAP = [
    [0, BTN.A],
    [2, BTN.B],
    [8, BTN.SELECT],
    [9, BTN.START],
    [12, BTN.UP],
    [13, BTN.DOWN],
    [14, BTN.LEFT],
    [15, BTN.RIGHT]
];
const STICK_DEAD_ZONE = 0.5;

const ROM_BUTTON_IDS = ['btn-pause', 'btn-reset', 'btn-save', 'btn-load', 'btn-save-mobile', 'btn-load-mobile', 'btn-region'];

// Region choice cycles AUTO -> NTSC -> PAL -> AUTO
const REGION_CHOICES = ['auto', 'ntsc', 'pal'];

// One emulator instance, reused for every ROM that is loaded
let nes = null;
let romName = '';
let romHash = '';            // FNV-1a hash of the ROM bytes, used in all per-game storage keys
let lastRom = null;          // {name, buffer} of the last ROM loaded, reloaded when the region changes
let regionChoice = 'auto';   // 'auto' | 'ntsc' | 'pal', per ROM
let canvas = null;
let ctx = null;
let imageData = null;
let frameView = null;        // Uint32Array view on imageData, created once

// Button bitmasks per player and input source; combined every frame.
// Touch controls only ever write to player 1.
const inputs = [
    { keyboard: 0, touch: 0, gamepad: 0 },   // player 1
    { keyboard: 0, touch: 0, gamepad: 0 }    // player 2
];

let muted = false;
let autoPaused = false;      // paused because the tab was hidden (resumes when visible again)
let dragDepth = 0;

// Frame pacing and statistics
let frameMs = 1000 / DEFAULT_FRAME_RATE;   // milliseconds per NES frame of the current region
let lastFrameTime = null;
let accumulator = 0;
let frameCount = 0;
let fpsTime = 0;
let lastSramCheck = 0;
let lastSavedSram = '';      // base64 of battery RAM as last written to localStorage

// Famicom Disk System
let fdsBios = null;          // Uint8Array(8192) of the FDS BIOS (localStorage or a loaded file)
let pendingFds = null;       // {name, buffer} of an FDS game that waits for the BIOS
let diskTarget = 0;          // disk side chosen with the DISK button (0 = 1A, 1 = 1B, ...; -1 = ejected)
let lastDiskWrites = -1;     // nes.fdsWriteCount() at the last disk save
let lastSavedDisk = '';      // JSON of the disk changes as last written to localStorage

// ----------------------------------------------------------------------------
// Setup
// ----------------------------------------------------------------------------
function $(id) {
    return document.getElementById(id);
}

function init() {
    canvas = $('screen');
    ctx = canvas.getContext('2d');
    imageData = ctx.createImageData(256, 240);
    frameView = new Uint32Array(imageData.data.buffer);

    $('rom-file').addEventListener('change', onRomInputChange);
    $('mobile-rom-file').addEventListener('change', onRomInputChange);

    $('btn-pause').addEventListener('click', togglePause);
    $('btn-reset').addEventListener('click', resetEmulator);
    $('btn-save').addEventListener('click', saveState);
    $('btn-load').addEventListener('click', loadState);
    $('btn-save-mobile').addEventListener('click', saveState);
    $('btn-load-mobile').addEventListener('click', loadState);
    $('btn-mute').addEventListener('click', toggleMute);
    $('btn-fullscreen').addEventListener('click', toggleFullscreen);
    $('btn-region').addEventListener('click', cycleRegion);
    $('bios-file').addEventListener('change', onBiosInputChange);
    $('btn-disk').addEventListener('click', cycleDisk);
    $('btn-disk-mobile').addEventListener('click', cycleDisk);
    canvas.addEventListener('dblclick', toggleFullscreen);
    loadStoredBios();
    updateBiosButton();
    updateDiskButtons();

    setRomButtonsEnabled(false);
    updateMuteButton();
    updateRegionButton();

    for (const [id, bit] of Object.entries(TOUCH_MAP)) {
        setupTouchButton($(id), bit);
    }

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', releaseKeyboard);

    // Browsers only allow audio after a user gesture
    document.addEventListener('pointerdown', resumeAudio);
    document.addEventListener('keydown', resumeAudio);

    // Battery saves: persist when leaving the page or hiding the tab
    window.addEventListener('beforeunload', saveSram);
    document.addEventListener('visibilitychange', onVisibilityChange);

    setupDragAndDrop();
    setFpsText('-');
    setStatus('Load a ROM to start');

    requestAnimationFrame(onAnimationFrame);
}

// ----------------------------------------------------------------------------
// Frame loop
// ----------------------------------------------------------------------------
function onAnimationFrame(now) {
    requestAnimationFrame(onAnimationFrame);
    pollGamepads();

    const elapsed = lastFrameTime === null ? 0 : Math.min(now - lastFrameTime, MAX_FRAME_DELTA_MS);
    lastFrameTime = now;

    if (!nes || !nes.running || nes.paused) {
        // Keep the clock current so resuming does not produce a burst of frames
        accumulator = 0;
        fpsTime = now;
        frameCount = 0;
        return;
    }

    // Run as many NES frames as the elapsed wall-clock time asks for, so the
    // game speed does not depend on the monitor refresh rate
    accumulator += elapsed;
    let frames = 0;
    while (accumulator >= frameMs && frames < MAX_FRAMES_PER_CALLBACK) {
        runFrame();
        accumulator -= frameMs;
        frames++;
    }
    accumulator = Math.min(accumulator, frameMs * MAX_FRAMES_PER_CALLBACK);

    if (frames > 0) drawFrame();

    if (now - lastSramCheck >= SRAM_CHECK_INTERVAL_MS) {
        lastSramCheck = now;
        saveSram();
    }

    if (now - fpsTime >= 1000) {
        const fps = frameCount * 1000 / (now - fpsTime);
        setFpsText(fps.toFixed(1) + ' fps');
        frameCount = 0;
        fpsTime = now;
    }
}

function runFrame() {
    nes.controller1.setButtons(combinedButtons(P1));
    nes.controller2.setButtons(combinedButtons(P2));
    nes.stepFrame();
    frameCount++;
}

// Frame time of the current region; read after a ROM load and after a region change
function refreshFrameMs() {
    const rate = nes ? nes.frameRate : undefined;
    const valid = typeof rate === 'number' && isFinite(rate) && rate > 0;
    frameMs = 1000 / (valid ? rate : DEFAULT_FRAME_RATE);
}

function drawFrame() {
    // ppu.frameBuffer is already in canvas byte order (0xFFBBGGRR)
    frameView.set(nes.ppu.frameBuffer);
    ctx.putImageData(imageData, 0, 0);
}

// ----------------------------------------------------------------------------
// Input: one setButton() shared by keyboard, touch and gamepad
// ----------------------------------------------------------------------------
function setButton(player, bit, pressed, source) {
    const mask = 1 << bit;
    const input = inputs[player];
    input[source] = pressed ? (input[source] | mask) : (input[source] & ~mask);
}

function combinedButtons(player) {
    const input = inputs[player];
    let bits = input.keyboard | input.touch | input.gamepad;
    // Real D-pads cannot press opposite directions; some games glitch if they do
    const leftRight = (1 << BTN.LEFT) | (1 << BTN.RIGHT);
    const upDown = (1 << BTN.UP) | (1 << BTN.DOWN);
    if ((bits & leftRight) === leftRight) bits &= ~leftRight;
    if ((bits & upDown) === upDown) bits &= ~upDown;
    return bits;
}

function releaseKeyboard() {
    for (const input of inputs) input.keyboard = 0;
}

function isTextField(el) {
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
}

// Returns {player, bit} for a game key, or null for any other key
function keyBinding(code) {
    if (KEY_MAP[code] !== undefined) return { player: P1, bit: KEY_MAP[code] };
    if (KEY_MAP_P2[code] !== undefined) return { player: P2, bit: KEY_MAP_P2[code] };
    return null;
}

function onKeyDown(e) {
    if (isTextField(e.target) || e.ctrlKey || e.altKey || e.metaKey) return;

    const binding = keyBinding(e.code);
    if (binding) {
        setButton(binding.player, binding.bit, true, 'keyboard');
        e.preventDefault();
        return;
    }

    // Action keys act once per press, not on key-repeat
    if (e.repeat) return;
    switch (e.code) {
        case 'KeyP': togglePause(); break;
        case 'KeyR': resetEmulator(); break;
        case 'KeyM': toggleMute(); break;
        case 'KeyF': toggleFullscreen(); break;
        case 'F2': e.preventDefault(); saveState(); break;
        case 'F4': e.preventDefault(); loadState(); break;
    }
}

function onKeyUp(e) {
    const binding = keyBinding(e.code);
    if (binding) {
        setButton(binding.player, binding.bit, false, 'keyboard');
        e.preventDefault();
    }
}

function setupTouchButton(el, bit) {
    const pointers = new Set();   // several fingers may hold the same button

    const press = (e) => {
        if (e.button !== 0) return;          // ignore right/middle mouse buttons
        e.preventDefault();
        try {
            el.setPointerCapture(e.pointerId);
        } catch (err) {
            // Capture not supported: pointerleave still releases the button
        }
        pointers.add(e.pointerId);
        el.classList.add('active');
        setButton(P1, bit, true, 'touch');
    };

    const release = (e) => {
        pointers.delete(e.pointerId);
        const held = pointers.size > 0;
        el.classList.toggle('active', held);
        setButton(P1, bit, held, 'touch');
    };

    el.addEventListener('pointerdown', press);
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
    el.addEventListener('pointerleave', release);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
}

// Button mask of one gamepad (standard mapping)
function gamepadMask(pad) {
    let mask = 0;
    for (const [index, bit] of PAD_BUTTON_MAP) {
        if (pad.buttons[index] && pad.buttons[index].pressed) mask |= 1 << bit;
    }
    const x = pad.axes[0] || 0;
    const y = pad.axes[1] || 0;
    if (x < -STICK_DEAD_ZONE) mask |= 1 << BTN.LEFT;
    if (x > STICK_DEAD_ZONE) mask |= 1 << BTN.RIGHT;
    if (y < -STICK_DEAD_ZONE) mask |= 1 << BTN.UP;
    if (y > STICK_DEAD_ZONE) mask |= 1 << BTN.DOWN;
    return mask;
}

// The first connected gamepad controls player 1, the second one player 2.
// A player without a gamepad keeps using the keyboard only.
function pollGamepads() {
    const all = navigator.getGamepads ? navigator.getGamepads() : [];
    const pads = Array.from(all).filter(Boolean);
    for (let player = 0; player < PLAYER_COUNT; player++) {
        const mask = pads[player] ? gamepadMask(pads[player]) : 0;
        for (let bit = 0; bit < 8; bit++) {
            setButton(player, bit, (mask & (1 << bit)) !== 0, 'gamepad');
        }
    }
}

// ----------------------------------------------------------------------------
// ROM loading
// ----------------------------------------------------------------------------
function onRomInputChange(e) {
    const input = e.target;
    const file = input.files && input.files[0];
    input.value = '';            // allow choosing the same file again
    if (file) loadRomFile(file);
}

function setupDragAndDrop() {
    const hasFiles = (e) => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');

    window.addEventListener('dragenter', (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepth++;
        document.body.classList.add('drop-target');
    });
    window.addEventListener('dragover', (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', (e) => {
        if (!hasFiles(e)) return;
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) document.body.classList.remove('drop-target');
    });
    window.addEventListener('drop', (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepth = 0;
        document.body.classList.remove('drop-target');
        if (e.dataTransfer.files.length > 0) loadRomFile(e.dataTransfer.files[0]);
    });
}

function loadRomFile(file) {
    const reader = new FileReader();
    reader.onload = () => loadRomData(file.name, reader.result);
    reader.onerror = () => setStatus('Could not read ' + file.name, true);
    reader.readAsArrayBuffer(file);
}

function loadRomData(name, buffer) {
    // An 8 KB file that is not a game is the FDS BIOS (Load ROM / drag & drop)
    if (isBiosFile(buffer)) {
        storeFdsBios(new Uint8Array(buffer), name);
        return;
    }
    saveSram();                  // keep the previous game's battery RAM / disk data before switching
    if (!nes) nes = new NES();
    if (fdsBios && nes.setFdsBios) nes.setFdsBios(fdsBios);

    const hash = fnv1a32(new Uint8Array(buffer));
    const region = readRegionChoice(hash);

    let info;
    try {
        info = nes.loadROM(buffer, { region, name });
    } catch (err) {
        if (err && err.code === 'FDS_BIOS_MISSING') {
            // Started automatically once the BIOS is supplied
            pendingFds = { name, buffer };
            setStatus('FDS-BIOS fehlt: ' + name + ' ist ein Famicom-Disk-System-Spiel. Bitte die BIOS-Datei (8 KB) ' +
                'über FDS-BIOS oder per Drag & Drop laden, danach startet das Spiel.', true);
            return;
        }
        console.error(err);
        setStatus('Could not load ' + name + ': ' + err.message, true);
        return;
    }
    pendingFds = null;

    romName = name;
    romHash = hash;
    regionChoice = region;
    lastRom = { name, buffer };
    updateRegionButton();
    refreshFrameMs();

    nes.apu.initAudio();         // idempotent
    restoreSram();               // must happen before the first stepFrame
    diskTarget = 0;              // the core starts FDS games with disk 1 side A inserted
    restoreDisk();
    updateDiskButtons();
    applyMute();

    nes.running = true;
    nes.paused = false;
    autoPaused = false;
    resumeAudio();

    const now = performance.now();
    accumulator = 0;
    frameCount = 0;
    fpsTime = now;
    lastSramCheck = now;

    setRomButtonsEnabled(true);
    updatePauseButton();
    setFpsText('-');
    if (info.fds) setStatus(`Running: ${name} (FDS, ${info.sides} Diskseite${info.sides === 1 ? '' : 'n'})`);
    else setStatus(`Running: ${name} (PRG: ${info.prgSize / 1024}KB, CHR: ${info.chrSize / 1024}KB, Mapper: ${info.mapper}, ${info.mirroring})`);
}

// ----------------------------------------------------------------------------
// Famicom Disk System: BIOS (stored once in localStorage), disk side, disk writes
// ----------------------------------------------------------------------------
function isBiosFile(buffer) {
    if (!buffer || buffer.byteLength !== FDS_BIOS_SIZE) return false;
    const h = new Uint8Array(buffer, 0, 4);
    const sig = String.fromCharCode(h[0], h[1], h[2], h[3]);
    return sig !== 'NES\x1a' && sig !== 'FDS\x1a';
}

function loadStoredBios() {
    try {
        const stored = localStorage.getItem(FDS_BIOS_KEY);
        if (stored) {
            const bytes = base64ToBytes(stored);
            if (bytes.length === FDS_BIOS_SIZE) fdsBios = bytes;
        }
    } catch (err) {
        console.warn('Ignoring unreadable FDS BIOS', err);
    }
}

function onBiosInputChange(e) {
    const input = e.target;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
        const bytes = new Uint8Array(reader.result);
        if (bytes.length !== FDS_BIOS_SIZE) {
            setStatus(`Keine FDS-BIOS-Datei: ${file.name} hat ${bytes.length} Bytes, erwartet werden ${FDS_BIOS_SIZE}.`, true);
            return;
        }
        storeFdsBios(bytes, file.name);
    };
    reader.onerror = () => setStatus('Could not read ' + file.name, true);
    reader.readAsArrayBuffer(file);
}

// Keeps the BIOS for this and later visits; starts an FDS game that was waiting for it
function storeFdsBios(bytes, name) {
    // Plausibility only: the reset vector of a 6502 BIOS at $E000-$FFFF points into the BIOS
    const reset = bytes[0x1FFC] | (bytes[0x1FFD] << 8);
    if (bytes.length !== FDS_BIOS_SIZE || reset < 0xE000) {
        setStatus('Keine FDS-BIOS-Datei: ' + name + ' (8 KB, aber kein gültiger Reset-Vektor)', true);
        return;
    }
    fdsBios = new Uint8Array(bytes);
    if (nes && nes.setFdsBios) nes.setFdsBios(fdsBios);
    let stored = true;
    try {
        localStorage.setItem(FDS_BIOS_KEY, bytesToBase64(fdsBios));
    } catch (err) {
        stored = false;
        setStatus('FDS-BIOS geladen, aber nicht gespeichert: ' + storageErrorText(err), true);
    }
    updateBiosButton();
    if (pendingFds) {
        const game = pendingFds;
        pendingFds = null;
        loadRomData(game.name, game.buffer);
    } else if (stored) {
        setStatus('FDS-BIOS geladen (' + name + ') und im Browser gespeichert');
    }
}

function updateBiosButton() {
    const btn = $('btn-bios');
    btn.classList.toggle('loaded', !!fdsBios);
    btn.textContent = fdsBios ? 'FDS-BIOS OK' : 'FDS-BIOS';
}

function isFdsGame() {
    return !!(nes && nes.isFDS && nes.isFDS());
}

// 0 -> "1A", 1 -> "1B", 2 -> "2A", ...; -1 -> no disk
function diskLabel(side) {
    return side < 0 ? 'LEER' : `${(side >> 1) + 1}${side & 1 ? 'B' : 'A'}`;
}

function updateDiskButtons() {
    const fds = isFdsGame();
    $('btn-disk').classList.toggle('hidden', !fds);
    $('btn-disk-mobile').classList.toggle('hidden', !fds);
    if (!fds) return;
    $('btn-disk').textContent = 'DISK: ' + diskLabel(diskTarget);
    $('btn-disk-mobile').textContent = '\u{1F4BE} ' + diskLabel(diskTarget);   // floppy icon: the mobile button is narrow
}

// DISK button: 1A -> 1B -> ... -> ejected -> 1A. A side change ejects the disk first
// (the core inserts the new side about half a second later, so the game notices).
function cycleDisk() {
    if (!isFdsGame()) return;
    const count = nes.fdsSideCount();
    diskTarget = diskTarget < 0 ? 0 : (diskTarget + 1 < count ? diskTarget + 1 : -1);
    if (diskTarget < 0) {
        nes.fdsEject();
        setStatus('Disk ausgeworfen');
    } else {
        nes.fdsInsert(diskTarget);
        setStatus('Disk eingelegt: Seite ' + diskLabel(diskTarget));
    }
    updateDiskButtons();
}

// Disk writes (game saves) are kept per game as a diff against the loaded image
function diskKey() {
    return 'nes_fds_disk_' + romHash;
}

function restoreDisk() {
    lastSavedDisk = '';
    lastDiskWrites = -1;
    if (!isFdsGame()) return;
    try {
        const stored = localStorage.getItem(diskKey());
        if (stored && nes.setDiskChanges(JSON.parse(stored))) lastSavedDisk = stored;
    } catch (err) {
        console.warn('Ignoring unreadable disk data', err);
    }
    lastDiskWrites = nes.fdsWriteCount();
}

// Writes the disk changes when the game wrote to the disk since the last call (or when forced)
function saveDisk(force) {
    if (!romHash || !isFdsGame()) return;
    const writes = nes.fdsWriteCount();
    if (!force && writes === lastDiskWrites) return;
    const changes = nes.getDiskChanges();
    const encoded = changes ? JSON.stringify(changes) : '';
    if (encoded === lastSavedDisk) {
        lastDiskWrites = writes;
        return;
    }
    try {
        if (encoded) localStorage.setItem(diskKey(), encoded);
        else localStorage.removeItem(diskKey());
        lastSavedDisk = encoded;
        lastDiskWrites = writes;
    } catch (err) {
        setStatus('Disk-Daten nicht gespeichert: ' + storageErrorText(err), true);
    }
}

// ----------------------------------------------------------------------------
// Region (NTSC / PAL), chosen per ROM and remembered in localStorage
// ----------------------------------------------------------------------------
function regionKey(hash) {
    return 'nes_region_' + hash;
}

// Stored choice of a ROM; AUTO when nothing (or nothing usable) is stored
function readRegionChoice(hash) {
    try {
        const stored = localStorage.getItem(regionKey(hash));
        return stored === 'ntsc' || stored === 'pal' ? stored : 'auto';
    } catch (err) {
        return 'auto';
    }
}

// AUTO is the default, so only NTSC/PAL are stored
function writeRegionChoice() {
    try {
        if (regionChoice === 'auto') {
            localStorage.removeItem(regionKey(romHash));
        } else {
            localStorage.setItem(regionKey(romHash), regionChoice);
        }
    } catch (err) {
        console.warn('Region choice not stored', err);
    }
}

// Advances the region choice; applies it to the running game right away
function cycleRegion() {
    if (!lastRom) return;
    const index = REGION_CHOICES.indexOf(regionChoice);
    regionChoice = REGION_CHOICES[(index + 1) % REGION_CHOICES.length];
    writeRegionChoice();
    updateRegionButton();

    if (regionChoice === 'auto') {
        // Re-detect the region by loading the ROM again (also restores battery RAM)
        loadRomData(lastRom.name, lastRom.buffer);
    } else {
        nes.setRegion(regionChoice);
        if (nes.powerOn) nes.powerOn(); else nes.reset();   // cold start in the new region
        refreshFrameMs();
    }
}

// FNV-1a 32-bit hash, returned as 8 hex digits
function fnv1a32(bytes) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) {
        hash ^= bytes[i];
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

// ----------------------------------------------------------------------------
// Battery saves (cartridge PRG RAM, per ROM)
// ----------------------------------------------------------------------------
function sramKey() {
    return 'nes_sram_' + romHash;
}

function hasBatterySram() {
    const mapper = nes && nes.mapper;
    return !!(mapper && mapper.battery && mapper.prgRam && mapper.prgRam.length === SRAM_SIZE);
}

// Battery bytes: PRG RAM, plus the mapper's optional extra battery-backed memory
// (mapper.batteryExtra, e.g. the N163's 128-byte internal RAM) appended.
function sramBytes() {
    const m = nes.mapper, extra = m.batteryExtra;
    if (!extra) return m.prgRam;
    const out = new Uint8Array(SRAM_SIZE + extra.length);
    out.set(m.prgRam); out.set(extra, SRAM_SIZE);
    return out;
}

function restoreSram() {
    lastSavedSram = '';
    if (!hasBatterySram()) return;

    const prgRam = nes.mapper.prgRam, extra = nes.mapper.batteryExtra;
    try {
        const stored = localStorage.getItem(sramKey());
        if (stored) {
            const bytes = base64ToBytes(stored);
            if (bytes.length === SRAM_SIZE) prgRam.set(bytes);
            else if (extra && bytes.length === SRAM_SIZE + extra.length) {
                prgRam.set(bytes.subarray(0, SRAM_SIZE));
                extra.set(bytes.subarray(SRAM_SIZE));
            }
        }
    } catch (err) {
        console.warn('Ignoring unreadable battery save', err);
    }
    lastSavedSram = bytesToBase64(sramBytes());
}

// Writes battery RAM only when it changed since the last write
function saveSram() {
    saveDisk(false);             // FDS games save to disk instead of battery RAM
    if (!romHash || !hasBatterySram()) return;

    const encoded = bytesToBase64(sramBytes());
    if (encoded === lastSavedSram) return;
    try {
        localStorage.setItem(sramKey(), encoded);
        lastSavedSram = encoded;
    } catch (err) {
        setStatus('Battery save not stored: ' + storageErrorText(err), true);
    }
}

function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
}

function base64ToBytes(text) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

// ----------------------------------------------------------------------------
// Save states (per ROM)
// ----------------------------------------------------------------------------
function stateKey() {
    return 'nes_state_' + romHash;
}

function storageErrorText(err) {
    return err && err.name === 'QuotaExceededError' ? 'browser storage is full' : (err && err.message);
}

function saveState() {
    if (!nes || !romHash) {
        setStatus('Load a ROM first', true);
        return;
    }
    try {
        const state = nes.saveState();
        state.romHash = romHash;
        localStorage.setItem(stateKey(), JSON.stringify(state));
        setStatus('State saved');
    } catch (err) {
        console.error('Save state failed', err);
        setStatus('Save failed: ' + storageErrorText(err), true);
    }
}

function loadState() {
    if (!nes || !romHash) {
        setStatus('Load a ROM first', true);
        return;
    }
    const json = localStorage.getItem(stateKey());
    if (!json) {
        setStatus('No save state for this game', true);
        return;
    }
    try {
        const state = JSON.parse(json);
        if (state.romHash !== romHash) {
            setStatus('Save state belongs to another game', true);
            return;
        }
        nes.loadState(state);
        if (isFdsGame()) {
            // the state brings its own disk contents and side
            diskTarget = nes.fdsCurrentSide();
            updateDiskButtons();
            saveDisk(true);
        }
        setStatus('State loaded');
    } catch (err) {
        console.error('Load state failed', err);
        setStatus('Load failed: ' + err.message, true);
    }
}

// ----------------------------------------------------------------------------
// System controls
// ----------------------------------------------------------------------------
function resetEmulator() {
    if (!nes || !nes.running) return;
    nes.reset();
    setStatus('Game reset');
}

function togglePause() {
    if (!nes || !nes.running) return;
    autoPaused = false;
    setPaused(!nes.paused);
    setStatus(nes.paused ? 'Paused' : 'Running: ' + romName);
}

function setPaused(paused) {
    nes.paused = paused;
    if (paused) {
        saveSram();
        setFpsText('-');
    }
    setAudioSuspended(paused);
    updatePauseButton();
}

function setAudioSuspended(suspended) {
    const audioCtx = nes && nes.apu.audioContext;
    if (!audioCtx) return;
    const pending = suspended ? audioCtx.suspend() : audioCtx.resume();
    if (pending && pending.catch) pending.catch(() => {});
}

function resumeAudio() {
    const audioCtx = nes && nes.apu.audioContext;
    if (audioCtx && audioCtx.state === 'suspended' && nes.running && !nes.paused) {
        setAudioSuspended(false);
    }
}

function onVisibilityChange() {
    if (document.hidden) {
        saveSram();
        releaseKeyboard();
        if (nes && nes.running && !nes.paused) {
            autoPaused = true;
            setPaused(true);
            setStatus('Paused (tab hidden)');
        }
    } else if (autoPaused) {
        autoPaused = false;
        setPaused(false);
        setStatus('Running: ' + romName);
    }
}

function toggleMute() {
    muted = !muted;
    applyMute();
}

function applyMute() {
    if (nes && nes.apu.setMuted) nes.apu.setMuted(muted);
    updateMuteButton();
}

function toggleFullscreen() {
    const wrapper = canvas.parentElement;
    if (document.fullscreenElement) {
        if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
    } else if (wrapper.requestFullscreen) {
        wrapper.requestFullscreen().catch(() => setStatus('Fullscreen was blocked by the browser', true));
    } else {
        setStatus('Fullscreen is not supported by this browser', true);
    }
}

// ----------------------------------------------------------------------------
// UI helpers
// ----------------------------------------------------------------------------
function setStatus(message, isError = false) {
    const el = $('status-text');
    el.textContent = message;
    el.classList.toggle('error', isError);
}

function setFpsText(text) {
    $('fps-text').textContent = text;
}

function setRomButtonsEnabled(enabled) {
    for (const id of ROM_BUTTON_IDS) {
        $(id).disabled = !enabled;
    }
}

function updatePauseButton() {
    $('btn-pause').textContent = nes && nes.paused ? 'RESUME' : 'PAUSE';
}

function updateMuteButton() {
    const btn = $('btn-mute');
    btn.textContent = muted ? 'UNMUTE' : 'MUTE';
    btn.classList.toggle('muted', muted);
}

function updateRegionButton() {
    $('btn-region').textContent = 'REGION: ' + regionChoice.toUpperCase();
}

// Initialize on load
window.addEventListener('DOMContentLoaded', init);
