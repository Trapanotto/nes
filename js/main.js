// ============================================================================
// Main application: browser UI glue
// ROM loading, frame pacing, input (keyboard / touch / gamepad), save states,
// battery saves and status messages. Plain functions, no framework.
// ============================================================================

const NES_FRAME_MS = 1000 / 60.0988;     // NTSC frame time
const MAX_FRAME_DELTA_MS = 100;          // clamp so a background tab cannot cause a burst
const MAX_FRAMES_PER_CALLBACK = 3;
const SRAM_CHECK_INTERVAL_MS = 2000;
const SRAM_SIZE = 8192;

// NES button bit indices
const BTN = { A: 0, B: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7 };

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

const ROM_BUTTON_IDS = ['btn-pause', 'btn-reset', 'btn-save', 'btn-load', 'btn-save-mobile', 'btn-load-mobile'];

// One emulator instance, reused for every ROM that is loaded
let nes = null;
let romName = '';
let romHash = '';            // FNV-1a hash of the ROM bytes, used in all per-game storage keys
let canvas = null;
let ctx = null;
let imageData = null;
let frameView = null;        // Uint32Array view on imageData, created once

// Button bitmasks per input source; combined every frame
const inputs = { keyboard: 0, touch: 0, gamepad: 0 };

let muted = false;
let autoPaused = false;      // paused because the tab was hidden (resumes when visible again)
let dragDepth = 0;

// Frame pacing and statistics
let lastFrameTime = null;
let accumulator = 0;
let frameCount = 0;
let fpsTime = 0;
let lastSramCheck = 0;
let lastSavedSram = '';      // base64 of battery RAM as last written to localStorage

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
    canvas.addEventListener('dblclick', toggleFullscreen);

    setRomButtonsEnabled(false);
    updateMuteButton();

    for (const [id, bit] of Object.entries(TOUCH_MAP)) {
        setupTouchButton($(id), bit);
    }

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', () => { inputs.keyboard = 0; });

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
    while (accumulator >= NES_FRAME_MS && frames < MAX_FRAMES_PER_CALLBACK) {
        runFrame();
        accumulator -= NES_FRAME_MS;
        frames++;
    }
    accumulator = Math.min(accumulator, NES_FRAME_MS * MAX_FRAMES_PER_CALLBACK);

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
    nes.controller1.setButtons(combinedButtons());
    nes.stepFrame();
    frameCount++;
}

function drawFrame() {
    // ppu.frameBuffer is already in canvas byte order (0xFFBBGGRR)
    frameView.set(nes.ppu.frameBuffer);
    ctx.putImageData(imageData, 0, 0);
}

// ----------------------------------------------------------------------------
// Input: one setButton() shared by keyboard, touch and gamepad
// ----------------------------------------------------------------------------
function setButton(bit, pressed, source) {
    const mask = 1 << bit;
    inputs[source] = pressed ? (inputs[source] | mask) : (inputs[source] & ~mask);
}

function combinedButtons() {
    let bits = inputs.keyboard | inputs.touch | inputs.gamepad;
    // Real D-pads cannot press opposite directions; some games glitch if they do
    const leftRight = (1 << BTN.LEFT) | (1 << BTN.RIGHT);
    const upDown = (1 << BTN.UP) | (1 << BTN.DOWN);
    if ((bits & leftRight) === leftRight) bits &= ~leftRight;
    if ((bits & upDown) === upDown) bits &= ~upDown;
    return bits;
}

function isTextField(el) {
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
}

function onKeyDown(e) {
    if (isTextField(e.target) || e.ctrlKey || e.altKey || e.metaKey) return;

    const bit = KEY_MAP[e.code];
    if (bit !== undefined) {
        setButton(bit, true, 'keyboard');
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
    const bit = KEY_MAP[e.code];
    if (bit !== undefined) {
        setButton(bit, false, 'keyboard');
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
        setButton(bit, true, 'touch');
    };

    const release = (e) => {
        pointers.delete(e.pointerId);
        const held = pointers.size > 0;
        el.classList.toggle('active', held);
        setButton(bit, held, 'touch');
    };

    el.addEventListener('pointerdown', press);
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
    el.addEventListener('pointerleave', release);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
}

function pollGamepads() {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    let mask = 0;
    for (const pad of pads) {
        if (!pad) continue;
        for (const [index, bit] of PAD_BUTTON_MAP) {
            if (pad.buttons[index] && pad.buttons[index].pressed) mask |= 1 << bit;
        }
        const x = pad.axes[0] || 0;
        const y = pad.axes[1] || 0;
        if (x < -STICK_DEAD_ZONE) mask |= 1 << BTN.LEFT;
        if (x > STICK_DEAD_ZONE) mask |= 1 << BTN.RIGHT;
        if (y < -STICK_DEAD_ZONE) mask |= 1 << BTN.UP;
        if (y > STICK_DEAD_ZONE) mask |= 1 << BTN.DOWN;
    }
    for (let bit = 0; bit < 8; bit++) {
        setButton(bit, (mask & (1 << bit)) !== 0, 'gamepad');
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
    saveSram();                  // keep the previous game's battery RAM before switching
    if (!nes) nes = new NES();

    let info;
    try {
        info = nes.loadROM(buffer);
    } catch (err) {
        console.error(err);
        setStatus('Could not load ' + name + ': ' + err.message, true);
        return;
    }

    romName = name;
    romHash = fnv1a32(new Uint8Array(buffer));

    nes.apu.initAudio();         // idempotent
    restoreSram();               // must happen before the first stepFrame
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
    setStatus(`Running: ${name} (PRG: ${info.prgSize / 1024}KB, CHR: ${info.chrSize / 1024}KB, Mapper: ${info.mapper}, ${info.mirroring})`);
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

function restoreSram() {
    lastSavedSram = '';
    if (!hasBatterySram()) return;

    const prgRam = nes.mapper.prgRam;
    try {
        const stored = localStorage.getItem(sramKey());
        if (stored) {
            const bytes = base64ToBytes(stored);
            if (bytes.length === SRAM_SIZE) prgRam.set(bytes);
        }
    } catch (err) {
        console.warn('Ignoring unreadable battery save', err);
    }
    lastSavedSram = bytesToBase64(prgRam);
}

// Writes battery RAM only when it changed since the last write
function saveSram() {
    if (!romHash || !hasBatterySram()) return;

    const encoded = bytesToBase64(nes.mapper.prgRam);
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
        inputs.keyboard = 0;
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

// Initialize on load
window.addEventListener('DOMContentLoaded', init);
