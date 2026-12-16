// ============================================================================
// Main application: browser UI glue
// ROM loading, frame pacing (incl. fast-forward and rewind), input (keyboard /
// touch / gamepad, remappable via js/input.js), save-state slots (js/storage.js),
// battery saves and status messages. Plain functions, no framework.
// The dialogs (settings, save states) and display options live in js/dialogs.js.
// Netplay (two browsers, lockstep over WebRTC) lives in js/netplay.js; its hooks here are marked NETPLAY.
// ============================================================================

const DEFAULT_FRAME_RATE = 60.0988;      // NTSC frames per second, fallback when the core reports none
const MAX_FRAME_DELTA_MS = 100;          // clamp so a background tab cannot cause a burst
const MAX_FRAMES_PER_CALLBACK = 3;       // at 1x; scaled with the fast-forward factor
const UNCAPPED_BUDGET_MS = 12;           // fast-forward "MAX": emulate this long per animation frame
const UNCAPPED_MAX_FRAMES = 60;
const SRAM_CHECK_INTERVAL_MS = 2000;
const SRAM_SIZE = 8192;
const FDS_BIOS_SIZE = 8192;              // Famicom Disk System BIOS, supplied by the user
const FDS_BIOS_KEY = 'nes_fds_bios';     // localStorage key of the BIOS (base64)
const FDS_SIDE_BYTES = 65500;
const SPEECH_ROM_PREFIX = 'nes_speech_';  // + ROM hash: sample ROM of the speech chip of a mapper 18 / 72 / 86 / 92 game (base64)
const SPEECH_ROM_MAX = 131072;           // the largest uPD775x ROM (uPD7758: 1 Mbit)
const OPTIONS_KEY = 'nes_options';       // {ffSpeed, rewindSeconds, volume, alignment, oamCorruption}
const SLOT_KEY = 'nes_slot';             // current save-state slot

// Rewind: a snapshot every REWIND_INTERVAL emulated frames; rewinding steps back one snapshot per frame
// period, i.e. runs at REWIND_INTERVAL x speed. Measurements: see js/rewind.js.
const REWIND_INTERVAL = 2;
const REWIND_MAX_BYTES = 64 * 1024 * 1024;
const FF_SPEEDS = ['2', '3', '4', '8', 'max'];
const REWIND_CHOICES = ['0', '10', '30', '60', '120'];

// Player index: 0 = player 1 (controller1), 1 = player 2 (controller2)
const P1 = 0;
const P2 = 1;
const PLAYER_COUNT = 2;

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

const STICK_DEAD_ZONE = 0.5;

const ROM_BUTTON_IDS = ['btn-pause', 'btn-reset', 'btn-save', 'btn-load', 'btn-save-mobile', 'btn-load-mobile', 'btn-region',
    'btn-rewind', 'btn-ff', 'btn-rewind-mobile', 'btn-ff-mobile', 'btn-cheats', 'btn-debug', 'btn-screenshot'];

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

// Held hotkeys (fast-forward / rewind) per input source
const holds = { keyboard: new Set(), gamepad: new Set(), touch: new Set() };
let prevPadHotkeys = new Set();

const bindings = new InputBindings(typeof localStorage !== 'undefined' ? localStorage : null);
let bindCapture = null;      // {id, kind: 'key'|'pad', baseline: Set} while waiting for a key / pad button

let muted = false;
let volume = 1;
let autoPaused = false;      // paused because the tab was hidden (resumes when visible again)
let dialogPaused = false;    // paused because a dialog is open
let dragDepth = 0;

// Frame pacing and statistics
let frameMs = 1000 / DEFAULT_FRAME_RATE;   // milliseconds per NES frame of the current region
let lastFrameTime = null;
let accumulator = 0;
let frameCount = 0;
let fpsTime = 0;
let lastSramCheck = 0;
let lastSavedSram = '';      // base64 of battery RAM as last written to localStorage

// Fast-forward and rewind
let ffSpeed = '4';           // one of FF_SPEEDS
let cpuPpuAlignment = 0;     // NES.alignment: 0 (default) or 2
let oamCorruption = false;   // PPU.oamCorruption
let ffToggled = false;
let ffActive = false;
let rewindSeconds = 30;      // 0 = rewind off
let rewindBuffer = null;
let rewinding = false;
let rewindAtStart = false;
let framesSinceSnapshot = 0;

// Save-state slots
let stateStore = null;       // LocalStateStore / IdbStateStore once storeReady has resolved
let storeReady = null;
let currentSlot = 1;
let slotInfo = [];           // [{slot, savedAt}] of the current game

// On-screen message
let osdText = '';
let osdUntil = 0;
let osdShown = null;

// Famicom Disk System
let fdsBios = null;          // Uint8Array(8192) of the FDS BIOS (localStorage or a loaded file)
let pendingFds = null;       // {name, buffer} of an FDS game that waits for the BIOS
let diskTarget = 0;          // disk side chosen with the DISK button (0 = 1A, 1 = 1B, ...; -1 = ejected)
let lastDiskWrites = -1;     // nes.fdsWriteCount() at the last disk save
let lastSavedDisk = '';      // JSON of the disk changes as last written to localStorage

// Speech chip (uPD7755C/7756C on mappers 18 / 72 / 86 / 92)
let speechRomLoaded = false; // the current game runs with a sample ROM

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
    $('btn-save').addEventListener('click', () => saveState());
    $('btn-load').addEventListener('click', () => loadState());
    $('btn-save-mobile').addEventListener('click', () => saveState());
    $('btn-load-mobile').addEventListener('click', () => loadState());
    $('btn-mute').addEventListener('click', toggleMute);
    $('btn-fullscreen').addEventListener('click', toggleFullscreen);
    $('btn-region').addEventListener('click', cycleRegion);
    $('bios-file').addEventListener('change', onBiosInputChange);
    $('speech-file').addEventListener('change', onSpeechInputChange);
    $('btn-speech-remove').addEventListener('click', removeSpeechRom);
    $('btn-barcode').addEventListener('click', openBarcodeDialog);
    $('btn-barcode-scan').addEventListener('click', scanBarcodeFromForm);
    $('barcode-digits').addEventListener('keydown', (e) => {
        if (e.code === 'Enter' || e.code === 'NumpadEnter') {
            e.preventDefault();
            scanBarcodeFromForm();
        }
    });
    $('btn-disk').addEventListener('click', cycleDisk);
    $('btn-disk-mobile').addEventListener('click', cycleDisk);
    $('btn-ff').addEventListener('click', toggleFastForward);
    $('btn-ff-mobile').addEventListener('click', toggleFastForward);
    setupHoldButton($('btn-rewind'), 'rewind');
    setupHoldButton($('btn-rewind-mobile'), 'rewind');
    $('slot-select').addEventListener('change', (e) => {
        selectSlot(parseInt(e.target.value, 10) || 1);
        if (e.target.blur) e.target.blur();      // arrow keys belong to the game again
    });
    $('volume').addEventListener('input', (e) => setVolume(e.target.value / 100));
    $('volume').addEventListener('change', (e) => { if (e.target.blur) e.target.blur(); });
    canvas.addEventListener('dblclick', toggleFullscreen);
    loadStoredBios();
    updateBiosButton();
    updateDiskButtons();
    updateBarcodeButton();

    bindings.load();
    loadOptions();
    currentSlot = readSlotChoice();
    rewindBuffer = makeRewindBuffer();

    setRomButtonsEnabled(false);
    updateMuteButton();
    updateRegionButton();
    updateFastForwardButtons();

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

    // Save states: IndexedDB if it can be opened, localStorage otherwise (see js/storage.js)
    const idb = typeof indexedDB !== 'undefined' ? indexedDB : null;
    storeReady = openStateStore(idb, typeof localStorage !== 'undefined' ? localStorage : null).then((store) => {
        stateStore = store;
        return store;
    });

    initDialogs();               // js/dialogs.js: settings / save-state dialogs, display options
    initCheatsUi();              // js/cheats.js, js/recorder.js, js/debugger.js
    initRecorderUi();
    initDebuggerUi();
    initNetplayUi();             // NETPLAY: js/netplay.js
    setupDragAndDrop();
    renderSlots();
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
    if (netplay) netplayPoll(now);            // NETPLAY: keepalive / timeout, also while paused
    updateOsd(now);

    const elapsed = lastFrameTime === null ? 0 : Math.min(now - lastFrameTime, MAX_FRAME_DELTA_MS);
    lastFrameTime = now;

    if (!nes || !nes.running || nes.paused) {
        // Keep the clock current so resuming does not produce a burst of frames
        accumulator = 0;
        fpsTime = now;
        frameCount = 0;
        if (rewinding) stopRewind();
        return;
    }

    updateSpeedState();

    // Run as many NES frames as the elapsed wall-clock time asks for, so the
    // game speed does not depend on the monitor refresh rate. Fast-forward
    // scales the clock (speed n) or runs for a fixed time budget (MAX).
    const speed = rewinding ? 1 : currentSpeed();
    let frames = 0;
    if (speed === Infinity) {
        const start = performance.now();
        do {
            advanceFrame();
            frames++;
        } while (frames < UNCAPPED_MAX_FRAMES && !nes.paused && performance.now() - start < UNCAPPED_BUDGET_MS);
        accumulator = 0;
    } else {
        const maxFrames = MAX_FRAMES_PER_CALLBACK * speed;
        accumulator += elapsed * speed;
        while (accumulator >= frameMs && frames < maxFrames && !nes.paused) {      // a breakpoint pauses in mid-loop
            if (!advanceFrame()) break;           // NETPLAY: waiting for the other player's input
            accumulator -= frameMs;
            frames++;
        }
        accumulator = Math.min(accumulator, frameMs * maxFrames);
    }

    if (frames > 0) drawFrame();

    if (now - lastSramCheck >= SRAM_CHECK_INTERVAL_MS) {
        lastSramCheck = now;
        saveSram();
    }

    if (videoRecorder && videoRecorder.active) updateRecordingUi(now);

    if (now - fpsTime >= 1000) {
        const fps = frameCount * 1000 / (now - fpsTime);
        setFpsText(fps.toFixed(1) + ' fps');
        frameCount = 0;
        fpsTime = now;
    }
}

// false only during a netplay session while the other player's input is missing
function advanceFrame() {
    if (netplayActive()) return netplayFrame();   // NETPLAY: lockstep frame (js/netplay.js)
    if (rewinding) rewindStep();
    else runFrame();
    return true;
}

function runFrame() {
    nes.controller1.setButtons(combinedButtons(P1));
    nes.controller2.setButtons(combinedButtons(P2));
    nes.stepFrame();
    if (cheats.hasRam) cheats.applyFrame();         // js/cheats.js: RAM codes
    frameCount++;
    if (rewindBuffer && !nes.paused && ++framesSinceSnapshot >= REWIND_INTERVAL) {
        framesSinceSnapshot = 0;
        takeSnapshot();
    }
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
    ctx.putImageData(imageData, 0, displayRowOffset());
}

// ----------------------------------------------------------------------------
// Fast-forward and rewind
// ----------------------------------------------------------------------------
function isHeld(id) {
    return holds.keyboard.has(id) || holds.gamepad.has(id) || holds.touch.has(id);
}

// 1 at normal speed, the fast-forward factor, or Infinity for MAX
function currentSpeed() {
    if (!ffActive) return 1;
    return ffSpeed === 'max' ? Infinity : parseInt(ffSpeed, 10) || 1;
}

function speedLabel() {
    return ffSpeed === 'max' ? 'MAX' : ffSpeed + 'x';
}

// Applies held keys / the toggle: starts or stops fast-forward and rewind
function updateSpeedState() {
    const wantFf = (ffToggled || isHeld('ffHold')) && !netplayActive();      // NETPLAY: no fast-forward
    if (wantFf !== ffActive) {
        ffActive = wantFf;
        updateFastForwardButtons();
        applyAudioHold();
    }
    const wantRewind = isHeld('rewind') && !!rewindBuffer && !!nes && nes.running && !nes.paused && !netplayActive();   // NETPLAY: no rewind
    if (wantRewind && !rewinding) startRewind();
    else if (!wantRewind && rewinding) stopRewind();
}

function toggleFastForward() {
    if (!nes || !nes.running) return;
    if (netplayBlocked('Der Schnellvorlauf')) return;     // NETPLAY
    ffToggled = !ffToggled;
    updateSpeedState();
    showOsd(ffToggled ? 'SCHNELLVORLAUF ' + speedLabel() : 'NORMALE GESCHWINDIGKEIT');
}

// No sound while fast-forwarding or rewinding: the APU keeps emulating, the speaker gets nothing, and
// on release the samples queued meanwhile are dropped (no burst of stale audio)
function applyAudioHold() {
    if (nes && nes.apu && nes.apu.holdOutput) nes.apu.holdOutput(ffActive || rewinding);
}

function makeRewindBuffer() {
    if (!rewindSeconds) return null;
    const entries = Math.ceil(rewindSeconds * DEFAULT_FRAME_RATE / REWIND_INTERVAL);
    return new RewindBuffer(entries, REWIND_MAX_BYTES);
}

function resetRewind() {
    if (rewinding) stopRewind();
    if (rewindBuffer) rewindBuffer.clear();
    framesSinceSnapshot = 0;
}

function takeSnapshot() {
    try {
        rewindBuffer.push(nes.saveSnapshot ? nes.saveSnapshot() : nes.saveState());
    } catch (err) {
        // A core without a usable snapshot path: rewind switches itself off, the game keeps running
        console.warn('Rewind snapshot failed, rewind disabled', err);
        rewindBuffer = null;
        setStatus('Zurückspulen ist für dieses Spiel nicht verfügbar: ' + (err && err.message), true);
    }
}

function startRewind() {
    rewinding = true;
    rewindAtStart = false;
    applyAudioHold();
}

function stopRewind() {
    rewinding = false;
    framesSinceSnapshot = 0;
    applyAudioHold();
    if (isFdsGame()) {
        // the snapshots carry the disk contents and the inserted side
        diskTarget = nes.fdsCurrentSide();
        updateDiskButtons();
        saveDisk(true);
    }
}

// One step back: the newest snapshot is loaded and one frame is run to get its picture (inputs released).
// The oldest snapshot stays in the buffer, so holding the key at the start keeps showing that point.
function rewindStep() {
    const buf = rewindBuffer;
    if (!buf || buf.count === 0) {
        rewindAtStart = true;
        return;
    }
    const state = buf.count > 1 ? buf.pop() : buf.peek();
    rewindAtStart = buf.count <= 1;
    nes.loadState(state);
    nes.controller1.setButtons(0);
    nes.controller2.setButtons(0);
    nes.stepFrame();
    frameCount++;
}

function rewindStats() {
    const buf = rewindBuffer;
    if (!buf) return { seconds: 0, bytes: 0 };
    return { seconds: buf.count * REWIND_INTERVAL / DEFAULT_FRAME_RATE, bytes: buf.bytes };
}

function setRewindSeconds(seconds) {
    rewindSeconds = REWIND_CHOICES.includes(String(seconds)) ? Number(seconds) : 30;
    if (rewinding) stopRewind();
    rewindBuffer = makeRewindBuffer();
    framesSinceSnapshot = 0;
    saveOptions();
}

function setFastForwardSpeed(speed) {
    ffSpeed = FF_SPEEDS.includes(String(speed)) ? String(speed) : '4';
    updateFastForwardButtons();
    saveOptions();
}

function updateFastForwardButtons() {
    for (const id of ['btn-ff', 'btn-ff-mobile']) $(id).classList.toggle('active', ffActive);
    $('btn-ff').textContent = ffActive ? '▶▶ ' + speedLabel() : '▶▶ SCHNELL';
}

// ----------------------------------------------------------------------------
// Options (fast-forward speed, rewind length, volume), stored together
// ----------------------------------------------------------------------------
function loadOptions() {
    try {
        const o = JSON.parse(localStorage.getItem(OPTIONS_KEY) || 'null');
        if (o) {
            if (FF_SPEEDS.includes(String(o.ffSpeed))) ffSpeed = String(o.ffSpeed);
            if (REWIND_CHOICES.includes(String(o.rewindSeconds))) rewindSeconds = Number(o.rewindSeconds);
            if (typeof o.volume === 'number' && o.volume >= 0 && o.volume <= 1) volume = o.volume;
            if (o.alignment === 2) cpuPpuAlignment = 2;
            oamCorruption = o.oamCorruption === true;
        }
    } catch (err) {
        // defaults
    }
    $('volume').value = String(Math.round(volume * 100));
}

function saveOptions() {
    try {
        localStorage.setItem(OPTIONS_KEY, JSON.stringify({ ffSpeed, rewindSeconds, volume, alignment: cpuPpuAlignment, oamCorruption }));
    } catch (err) {
        console.warn('Options not stored', err);
    }
}

// Accuracy options of the core (CPU/PPU clock alignment, OAM corruption)
function applyAccuracyOptions() {
    if (!nes) return;
    if (netplayActive()) return;          // NETPLAY: the host's options hold for the session; applied when it ends
    if (nes.setAlignment && nes.alignment !== cpuPpuAlignment) nes.setAlignment(cpuPpuAlignment);
    if (nes.ppu) nes.ppu.oamCorruption = oamCorruption;
}

function setCpuPpuAlignment(a) {
    cpuPpuAlignment = Number(a) === 2 ? 2 : 0;
    applyAccuracyOptions();
    saveOptions();
}

function setOamCorruption(on) {
    oamCorruption = !!on;
    applyAccuracyOptions();
    saveOptions();
}

function setVolume(v) {
    volume = Math.min(1, Math.max(0, Number(v) || 0));
    applyVolume();
    for (const id of ['volume', 'opt-volume']) {
        const el = $(id);
        if (el && String(el.value) !== String(Math.round(volume * 100))) el.value = String(Math.round(volume * 100));
    }
    saveOptions();
}

function applyVolume() {
    if (nes && nes.apu.setVolume) nes.apu.setVolume(volume);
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
    holds.keyboard.clear();
}

function isTextField(el) {
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
}

function playerOf(action) {
    return action.group === 'p1' ? P1 : P2;
}

function onKeyDown(e) {
    if (bindCapture) {
        handleCaptureKey(e);
        return;
    }
    if (isTextField(e.target) || e.ctrlKey || e.altKey || e.metaKey) return;
    if (anyDialogOpen()) return;          // keys belong to the dialog (Esc closes it)

    const id = bindings.actionForKey(e.code);
    if (!id) return;
    const action = INPUT_ACTION_BY_ID[id];
    e.preventDefault();
    if (action.group !== 'sys') {
        setButton(playerOf(action), action.bit, true, 'keyboard');
        return;
    }
    if (action.hold) {
        holds.keyboard.add(id);
        return;
    }
    // Hotkeys act once per press, not on key-repeat
    if (e.repeat) return;
    runHotkey(id);
}

function onKeyUp(e) {
    const id = bindings.actionForKey(e.code);
    if (!id) return;
    const action = INPUT_ACTION_BY_ID[id];
    if (action.group !== 'sys') {
        setButton(playerOf(action), action.bit, false, 'keyboard');
        e.preventDefault();
    } else if (action.hold) {
        holds.keyboard.delete(id);
    }
}

function runHotkey(id) {
    switch (id) {
        case 'pause': togglePause(); break;
        case 'reset': resetEmulator(); break;
        case 'mute': toggleMute(); break;
        case 'fullscreen': toggleFullscreen(); break;
        case 'save': saveState(); break;
        case 'load': loadState(); break;
        case 'slotPrev': selectSlot(currentSlot === 1 ? SLOT_COUNT : currentSlot - 1, true); break;
        case 'slotNext': selectSlot(currentSlot === SLOT_COUNT ? 1 : currentSlot + 1, true); break;
        case 'ffToggle': toggleFastForward(); break;
        case 'screenshot': takeScreenshot(); break;
        case 'record': toggleRecording(); break;
        case 'debugger': if (nes && romHash && !netplayBlocked('Der Debugger')) openDialog('dlg-debug'); break;   // NETPLAY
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

// A button that holds a hotkey (rewind) while pressed with mouse, finger or (keyboard) space/enter
function setupHoldButton(el, id) {
    const pointers = new Set();
    const update = () => {
        const held = pointers.size > 0;
        el.classList.toggle('active', held);
        if (held) holds.touch.add(id); else holds.touch.delete(id);
    };
    el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || el.disabled) return;
        e.preventDefault();
        try { el.setPointerCapture(e.pointerId); } catch (err) { /* see setupTouchButton */ }
        pointers.add(e.pointerId);
        update();
    });
    const release = (e) => { pointers.delete(e.pointerId); update(); };
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
    el.addEventListener('pointerleave', release);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('keydown', (e) => {
        if ((e.code === 'Space' || e.code === 'Enter') && !el.disabled) { pointers.add('key'); update(); e.preventDefault(); }
    });
    el.addEventListener('keyup', (e) => {
        if (e.code === 'Space' || e.code === 'Enter') { pointers.delete('key'); update(); }
    });
    el.addEventListener('blur', () => { pointers.delete('key'); update(); });
}

// The first connected gamepad controls player 1, the second one player 2.
// A player without a gamepad keeps using the keyboard only. Hotkey buttons work on every pad.
function pollGamepads() {
    const all = navigator.getGamepads ? navigator.getGamepads() : [];
    const pads = Array.from(all).filter(Boolean);
    if (bindCapture && bindCapture.kind === 'pad') checkPadCapture(pads);
    for (let player = 0; player < PLAYER_COUNT; player++) {
        const mask = pads[player] ? bindings.padMask(player, pads[player], STICK_DEAD_ZONE) : 0;
        for (let bit = 0; bit < 8; bit++) {
            setButton(player, bit, (mask & (1 << bit)) !== 0, 'gamepad');
        }
    }
    const pressed = new Set(bindCapture || anyDialogOpen() ? [] : bindings.padHotkeys(pads));
    holds.gamepad.clear();
    for (const id of pressed) {
        if (INPUT_ACTION_BY_ID[id].hold) holds.gamepad.add(id);
        else if (!prevPadHotkeys.has(id)) runHotkey(id);
    }
    prevPadHotkeys = pressed;
}

// ----------------------------------------------------------------------------
// ROM loading (and every other file: save states, .sav, BIOS)
// ----------------------------------------------------------------------------
function onRomInputChange(e) {
    const input = e.target;
    const file = input.files && input.files[0];
    input.value = '';            // allow choosing the same file again
    if (file) openFile(file);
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
        if (e.dataTransfer.files.length > 0) openFile(e.dataTransfer.files[0]);
    });
}

function readFile(file, onData) {
    const reader = new FileReader();
    reader.onload = () => onData(reader.result);
    reader.onerror = () => setStatus('Could not read ' + file.name, true);
    reader.readAsArrayBuffer(file);
}

// Load ROM / drag & drop: a save-state file is imported, a .sav goes into battery RAM, anything else is
// a ROM, an FDS disk or the FDS BIOS
function openFile(file) {
    readFile(file, (buffer) => routeFile(file.name, buffer));
}

function routeFile(name, buffer) {
    const bytes = new Uint8Array(buffer);
    if (looksLikeJson(bytes)) importStateData(name, bytes);
    else if (/\.(sav|srm)$/i.test(name)) importBatteryData(name, bytes);
    else loadRomData(name, buffer);
}

function looksLikeJson(bytes) {
    for (let i = 0; i < bytes.length && i < 64; i++) {
        const b = bytes[i];
        if (b === 0x20 || b === 0x09 || b === 0x0A || b === 0x0D || b === 0xEF || b === 0xBB || b === 0xBF) continue;
        return b === 0x7B;   // '{'
    }
    return false;
}

function bytesToText(bytes) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
    let s = '';
    for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return s;
}

function loadRomData(name, buffer) {
    // An 8 KB file that is not a game is the FDS BIOS (Load ROM / drag & drop)
    if (isBiosFile(buffer)) {
        storeFdsBios(new Uint8Array(buffer), name);
        return;
    }
    netplayRomChanged();         // NETPLAY: another ROM (or a restart) ends the session
    saveSram();                  // keep the previous game's battery RAM / disk data before switching
    netplayBatteryBlocked = false;   // NETPLAY: a guest's blocked battery RAM ends with the game
    if (!nes) nes = new NES();
    applyAccuracyOptions();
    if (fdsBios && nes.setFdsBios) nes.setFdsBios(fdsBios);

    const hash = fnv1a32(new Uint8Array(buffer));
    const region = readRegionChoice(hash);

    const speechRom = readSpeechRom(hash);   // speech chip samples of this game (mappers 18 / 72 / 86 / 92), if supplied

    let info;
    try {
        info = nes.loadROM(buffer, { region, name, speechRom });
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
    resetRewind();
    cheats.setGame(nes, hash, typeof localStorage !== 'undefined' ? localStorage : null);   // js/cheats.js
    updateCheatsButton();
    dbg.attach(nes);
    dbg.clearBreakpoints();       // addresses of the previous game mean nothing here

    nes.apu.initAudio();         // idempotent
    restoreSram();               // must happen before the first stepFrame
    diskTarget = 0;              // the core starts FDS games with disk 1 side A inserted
    restoreDisk();
    updateDiskButtons();
    speechRomLoaded = !!speechRom && hasSpeechChip();
    updateSpeechButtons();
    updateBarcodeButton();
    applyMute();
    applyVolume();
    applyAudioHold();

    nes.running = true;
    nes.paused = false;
    autoPaused = false;
    if (dialogPaused) nes.paused = true;     // a dialog is still open (e.g. import from the dialog)
    resumeAudio();

    const now = performance.now();
    accumulator = 0;
    frameCount = 0;
    fpsTime = now;
    lastSramCheck = now;

    setRomButtonsEnabled(true);
    updatePauseButton();
    setFpsText('-');
    refreshSlots();
    renderSavesDialog();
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
    readFile(file, (buffer) => {
        const bytes = new Uint8Array(buffer);
        if (bytes.length !== FDS_BIOS_SIZE) {
            setStatus(`Keine FDS-BIOS-Datei: ${file.name} hat ${bytes.length} Bytes, erwartet werden ${FDS_BIOS_SIZE}.`, true);
            return;
        }
        storeFdsBios(bytes, file.name);
    });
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

// ----------------------------------------------------------------------------
// Speech chip (NEC uPD7755C/7756C) of some mapper 18 / 72 / 86 / 92 games: its samples are in the chip's mask
// ROM, not in the .nes file. The user picks a dump once per game; it is stored per ROM hash
// (localStorage, like cheats) and attached at every load of that game (NES.loadROM opts.speechRom).
// Without it the chip stays silent and the game runs as before.
// ----------------------------------------------------------------------------
function speechRomKey(hash) {
    return SPEECH_ROM_PREFIX + hash;
}

// Plausibility only: the sample table header of these chips (byte 0 = last sample, then 5A A5 69 55)
function isSpeechRom(bytes) {
    return bytes.length >= 7 && bytes.length <= SPEECH_ROM_MAX &&
        bytes[1] === 0x5A && bytes[2] === 0xA5 && bytes[3] === 0x69 && bytes[4] === 0x55;
}

function readSpeechRom(hash) {
    try {
        const stored = localStorage.getItem(speechRomKey(hash));
        if (stored) {
            const bytes = base64ToBytes(stored);
            if (isSpeechRom(bytes)) return bytes;
        }
    } catch (err) {
        console.warn('Ignoring unreadable speech ROM', err);
    }
    return null;
}

// The loaded game's board can carry the chip (mapper 18 or 86)
function hasSpeechChip() {
    return !!(nes && romHash && typeof nes.hasSpeechChip === 'function' && nes.hasSpeechChip());
}

function onSpeechInputChange(e) {
    const input = e.target;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file || !hasSpeechChip()) return;
    const hash = romHash;
    readFile(file, (buffer) => {
        const bytes = new Uint8Array(buffer);
        if (!isSpeechRom(bytes)) {
            setStatus('Kein Sprach-ROM: ' + file.name + ' (erwartet: Sample-ROM des µPD7755C/7756C, ' +
                'beginnt mit xx 5A A5 69 55, höchstens 128 KB)', true);
            return;
        }
        if (hash !== romHash || !hasSpeechChip()) return;   // another game was loaded meanwhile
        nes.setSpeechRom(bytes);
        speechRomLoaded = true;
        updateSpeechButtons();
        try {
            localStorage.setItem(speechRomKey(hash), bytesToBase64(bytes));
            setStatus('Sprach-ROM geladen (' + file.name + ') und für dieses Spiel gespeichert');
        } catch (err) {
            setStatus('Sprach-ROM geladen, aber nicht gespeichert: ' + storageErrorText(err), true);
        }
    });
}

function removeSpeechRom() {
    if (!hasSpeechChip()) return;
    nes.setSpeechRom(null);
    speechRomLoaded = false;
    updateSpeechButtons();
    try {
        localStorage.removeItem(speechRomKey(romHash));
    } catch (err) {
        console.warn('Could not remove the stored speech ROM', err);
    }
    setStatus('Sprach-ROM für dieses Spiel entfernt');
}

// SPRACH-ROM only for games whose board can carry the chip; the remove button only while one is attached
function updateSpeechButtons() {
    const show = hasSpeechChip();
    const btn = $('btn-speech');
    btn.classList.toggle('hidden', !show);
    btn.classList.toggle('loaded', show && speechRomLoaded);
    btn.textContent = show && speechRomLoaded ? 'SPRACH-ROM OK' : 'SPRACH-ROM';
    $('btn-speech-remove').classList.toggle('hidden', !(show && speechRomLoaded));
}

// ----------------------------------------------------------------------------
// Datach barcode reader (mapper 157): STRICHCODE button (only for those games) and its dialog.
// The digits go to the core (NES.inputBarcode), which swipes the code through the reader at
// the current CPU cycle; the game sees it once it runs again (the dialog pauses it).
// ----------------------------------------------------------------------------
function hasBarcodeReader() {
    return !!(nes && romHash && typeof nes.hasBarcodeReader === 'function' && nes.hasBarcodeReader());
}

function updateBarcodeButton() {
    $('btn-barcode').classList.toggle('hidden', !hasBarcodeReader());
}

// UPC-E (8 digits) -> the 12 digits of its UPC-A code, whose check digit it carries
function upceToUpca(s) {
    const d = s.slice(1, 7), x = d[5];
    const body = x <= '2' ? d.slice(0, 2) + x + '0000' + d.slice(2, 5) :
        x === '3' ? d.slice(0, 3) + '00000' + d.slice(3, 5) :
            x === '4' ? d.slice(0, 4) + '00000' + d[4] : d.slice(0, 5) + '0000' + x;
    return s[0] + body + s[7];
}

// '' for a valid EAN-13 / EAN-8 / UPC-A code, or UPC-E with kind 'upce' (spaces and dashes
// allowed), else the message to show
function barcodeError(text, kind) {
    let d = String(text).replace(/[\s-]/g, '');
    if (d === '') return 'Bitte die Ziffern unter dem Strichcode eingeben.';
    if (!/^\d+$/.test(d)) return 'Nur Ziffern eingeben.';
    if (kind === 'upce') {
        if (d.length !== 8) return `UPC-E: 8 Ziffern nötig, eingegeben: ${d.length}.`;
        if (d[0] > '1') return 'UPC-E beginnt mit 0 oder 1.';
        d = upceToUpca(d);
    } else if (d.length !== 13 && d.length !== 12 && d.length !== 8) {
        return `13, 12 oder 8 Ziffern nötig, eingegeben: ${d.length}.`;
    }
    let sum = 0;
    for (let i = 0; i < d.length - 1; i++) sum += (d.charCodeAt(i) - 48) * ((d.length - 1 - i) & 1 ? 3 : 1);
    const check = (10 - sum % 10) % 10;
    if (check !== d.charCodeAt(d.length - 1) - 48) return `Prüfziffer falsch: die letzte Ziffer müsste ${check} sein.`;
    return '';
}

function setBarcodeMsg(text, isError) {
    const el = $('barcode-msg');
    el.textContent = text;
    el.classList.toggle('error', !!isError);
}

function openBarcodeDialog() {
    if (!hasBarcodeReader()) return;
    if (netplayActive()) {           // NETPLAY: the code would reach only this side
        setStatus('Strichcodes gehen im Netzwerkspiel nicht', true);
        return;
    }
    openDialog('dlg-barcode');
}

function renderBarcodeDialog() {
    setBarcodeMsg('');
    $('barcode-digits').focus();
}

function scanBarcodeFromForm() {
    if (!hasBarcodeReader()) {
        setBarcodeMsg('Dieses Spiel hat keinen Strichcodeleser.', true);
        return;
    }
    const text = $('barcode-digits').value;
    const kind = $('barcode-kind').value === 'upce' ? 'upce' : 'ean';
    const err = barcodeError(text, kind);
    if (err) {
        setBarcodeMsg(err, true);
        return;
    }
    const digits = text.replace(/[\s-]/g, '');
    if (!nes.inputBarcode(digits, kind)) {
        setBarcodeMsg('Der Leser hat den Code nicht angenommen.', true);
        return;
    }
    $('barcode-digits').value = '';
    closeDialog('dlg-barcode');
    setStatus(`Strichcode ${digits} eingelesen`);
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
    if (netplayActive()) {           // NETPLAY: both sides change the disk at the same frame
        netplayRequestDisk();
        return;
    }
    applyDiskCycle();
}

function applyDiskCycle() {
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
    if (!romHash || !isFdsGame()) return true;
    if (netplayBatteryBlocked) return true;      // NETPLAY: the disk of a guest session is the host's
    const writes = nes.fdsWriteCount();
    if (!force && writes === lastDiskWrites) return true;
    const changes = nes.getDiskChanges();
    const encoded = changes ? JSON.stringify(changes) : '';
    if (encoded === lastSavedDisk) {
        lastDiskWrites = writes;
        return true;
    }
    try {
        if (encoded) localStorage.setItem(diskKey(), encoded);
        else localStorage.removeItem(diskKey());
        lastSavedDisk = encoded;
        lastDiskWrites = writes;
        return true;
    } catch (err) {
        setStatus('Disk-Daten nicht gespeichert: ' + storageErrorText(err), true);
        return false;
    }
}

// .fds file of the current disk contents (incl. everything the game wrote)
function exportDisk() {
    if (!isFdsGame()) {
        setStatus('Nur für Famicom-Disk-System-Spiele', true);
        return;
    }
    downloadFile(baseName(romName) + ' (gespeichert).fds', nes.getDiskData(), 'application/octet-stream');
    setStatus('Disk exportiert');
}

// Sides of an .fds file (fwNES header or raw), each 65500 bytes; null if it is no disk image
function fdsSides(bytes) {
    let off = 0;
    if (bytes.length >= 16 && bytes[0] === 0x46 && bytes[1] === 0x44 && bytes[2] === 0x53 && bytes[3] === 0x1A) off = 16;
    else if (!(bytes[0] === 0x01 && bytes[1] === 0x2A)) return null;
    const sides = [];
    for (let p = off; p + 56 <= bytes.length; p += FDS_SIDE_BYTES) sides.push(bytes.subarray(p, Math.min(bytes.length, p + FDS_SIDE_BYTES)));
    return sides.length ? sides : null;
}

// Disk info block, bytes $0F-$16: maker, game name, type, version, side, disk number
function sameDisk(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i][0] !== 0x01 || b[i][0] !== 0x01) return false;
        for (let k = 0x0F; k <= 0x16; k++) if (a[i][k] !== b[i][k]) return false;
    }
    return true;
}

// Replaces the game's disk with an exported .fds of the same game and restarts it
function importDiskData(name, bytes) {
    if (!isFdsGame()) {
        setStatus('Zuerst das passende FDS-Spiel laden, dann die Disk importieren.', true);
        return;
    }
    const sides = fdsSides(bytes);
    const own = fdsSides(nes.getDiskData());
    if (!sides) {
        setStatus(name + ' ist keine FDS-Disk-Datei.', true);
        return;
    }
    if (!sameDisk(sides, own)) {
        setStatus(name + ' ist eine Disk eines anderen Spiels (oder mit anderer Seitenzahl) und passt nicht zu ' + romName + '.', true);
        return;
    }
    let ok = false;
    try {
        ok = nes.setDiskData(bytes);
    } catch (err) {
        ok = false;
    }
    if (!ok) {
        setStatus(name + ' passt nicht auf die Disk von ' + romName + ' (zu viele Daten).', true);
        return;
    }
    if (!saveDisk(true)) return;
    loadRomData(lastRom.name, lastRom.buffer);     // restart from the imported disk
    setStatus('Disk importiert, Spiel neu gestartet');
    showOsd('DISK IMPORTIERT');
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
    if (netplayBlocked('Der Regionswechsel')) return;     // NETPLAY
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
        resetRewind();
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
    return !!(mapper && mapper.battery && (batteryRam(mapper).length >= SRAM_SIZE || mapper.batteryExtra));
}

// The cartridge's battery-backed RAM: 8 KB PRG RAM, more on boards that have it (MMC5: up to 64 KB)
function batteryRam(mapper) {
    return mapper.batteryRam || mapper.prgRam || new Uint8Array(0);
}

// Battery bytes: the battery RAM, plus the mapper's optional extra battery-backed memory
// (mapper.batteryExtra, e.g. the N163's 128-byte internal RAM) appended.
function sramBytes() {
    const m = nes.mapper, ram = batteryRam(m), extra = m.batteryExtra;
    if (!extra) return ram;
    const out = new Uint8Array(ram.length + extra.length);
    out.set(ram); out.set(extra, ram.length);
    return out;
}

// Puts battery bytes (the battery RAM, optionally followed by the extra memory) into the cartridge.
// A shorter file in whole 8 KB banks (a save from before the full RAM was stored, or from an
// emulator that keeps less) fills the front of a larger RAM; the rest is cleared.
function setSramBytes(bytes) {
    const ram = batteryRam(nes.mapper), extra = nes.mapper.batteryExtra;
    if (bytes.length === ram.length) {
        ram.set(bytes);
        return true;
    }
    if (extra && bytes.length === ram.length + extra.length) {
        ram.set(bytes.subarray(0, ram.length));
        extra.set(bytes.subarray(ram.length));
        return true;
    }
    if (bytes.length >= SRAM_SIZE && bytes.length < ram.length && bytes.length % SRAM_SIZE === 0) {
        ram.fill(0);
        ram.set(bytes);
        return true;
    }
    return false;
}

function batterySizesText() {
    const ram = batteryRam(nes.mapper), extra = nes.mapper.batteryExtra;
    let text = String(ram.length);
    if (extra) text += ' oder ' + (ram.length + extra.length);
    if (ram.length > SRAM_SIZE) text += ' (oder weniger, in 8192er-Schritten)';
    return text;
}

function restoreSram() {
    lastSavedSram = '';
    if (!hasBatterySram()) return;

    try {
        const stored = localStorage.getItem(sramKey());
        if (stored) setSramBytes(base64ToBytes(stored));
    } catch (err) {
        console.warn('Ignoring unreadable battery save', err);
    }
    lastSavedSram = bytesToBase64(sramBytes());
}

// Writes battery RAM only when it changed since the last write
function saveSram() {
    saveDisk(false);             // FDS games save to disk instead of battery RAM
    if (!romHash || !hasBatterySram()) return true;
    if (netplayBatteryBlocked) return true;      // NETPLAY: the battery RAM of a guest session is the host's

    const encoded = bytesToBase64(sramBytes());
    if (encoded === lastSavedSram) return true;
    try {
        localStorage.setItem(sramKey(), encoded);
        lastSavedSram = encoded;
        return true;
    } catch (err) {
        setStatus('Battery save not stored: ' + storageErrorText(err), true);
        return false;
    }
}

// .sav file: the raw battery bytes (8 KB PRG RAM, as other emulators write it; MMC5 games their whole
// battery RAM; N163 games also carry their 128 bytes of internal RAM behind it)
function exportBattery() {
    if (!hasBatterySram()) {
        setStatus(romHash ? 'Dieses Spiel hat keinen Batteriespeicher.' : 'Load a ROM first', true);
        return;
    }
    downloadFile(baseName(romName) + '.sav', sramBytes().slice(), 'application/octet-stream');
    setStatus('Batteriespeicher exportiert');
}

function importBatteryData(name, bytes) {
    if (!romHash) {
        setStatus('Bitte zuerst das passende Spiel laden, dann den Batteriespeicher importieren.', true);
        return;
    }
    if (!hasBatterySram()) {
        setStatus(romName + ' hat keinen Batteriespeicher, ' + name + ' kann nicht importiert werden.', true);
        return;
    }
    if (!setSramBytes(bytes)) {
        setStatus(`${name} hat ${bytes.length} Bytes, erwartet werden ${batterySizesText()} Bytes (Batteriespeicher).`, true);
        return;
    }
    if (!saveSram()) return;
    loadRomData(lastRom.name, lastRom.buffer);       // restart: the game reads its save at power-on
    setStatus('Batteriespeicher importiert, Spiel neu gestartet');
    showOsd('BATTERIESPEICHER IMPORTIERT');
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
// Save states: slots per ROM (js/storage.js), files
// ----------------------------------------------------------------------------
function storageErrorText(err) {
    return err && err.name === 'QuotaExceededError' ? 'der Browser-Speicher ist voll' : (err && err.message);
}

function readSlotChoice() {
    try {
        const n = parseInt(localStorage.getItem(SLOT_KEY), 10);
        return n >= 1 && n <= SLOT_COUNT ? n : 1;
    } catch (err) {
        return 1;
    }
}

function selectSlot(slot, announce) {
    currentSlot = Math.min(SLOT_COUNT, Math.max(1, slot | 0));
    try {
        localStorage.setItem(SLOT_KEY, String(currentSlot));
    } catch (err) {
        // kept in memory
    }
    renderSlots();
    if (announce) {
        const info = slotInfo.find((s) => s.slot === currentSlot);
        showOsd(`SLOT ${currentSlot}: ${info ? formatSavedAt(info.savedAt) : 'LEER'}`);
    }
}

// Re-reads which slots of the current game are used (after a ROM load, a save or an import)
function refreshSlots() {
    const hash = romHash;
    if (!hash) {
        slotInfo = [];
        renderSlots();
        return Promise.resolve();
    }
    return storeReady
        .then((store) => store.migrate(hash).catch(() => false).then(() => store.list(hash)))
        .then((list) => {
            if (hash !== romHash) return;
            slotInfo = list;
            renderSlots();
        }, (err) => console.warn('Slot list not available', err));
}

function saveState(slot = currentSlot) {
    if (!nes || !romHash) {
        setStatus('Load a ROM first', true);
        return Promise.resolve(false);
    }
    let record;
    try {
        record = { v: 1, romHash, romName, slot, savedAt: Date.now(), state: nes.saveState() };
    } catch (err) {
        console.error('Save state failed', err);
        setStatus('Speichern fehlgeschlagen: ' + err.message, true);
        return Promise.resolve(false);
    }
    return storeReady.then((store) => store.put(record)).then(() => {
        setStatus(`Slot ${slot} gespeichert`);
        showOsd(`SLOT ${slot} GESPEICHERT`);
        return refreshSlots().then(() => true);
    }, (err) => {
        console.error('Save state failed', err);
        setStatus(`Slot ${slot} nicht gespeichert: ` + storageErrorText(err), true);
        return false;
    });
}

function loadState(slot = currentSlot) {
    if (!nes || !romHash) {
        setStatus('Load a ROM first', true);
        return Promise.resolve(false);
    }
    const hash = romHash;
    return storeReady.then((store) => store.get(hash, slot)).then((record) => {
        if (hash !== romHash) return false;                 // another game was loaded meanwhile
        if (!record) {
            setStatus(`Slot ${slot} ist leer (kein Spielstand für dieses Spiel)`, true);
            return false;
        }
        return applyState(record, `Slot ${slot} geladen`);
    }, (err) => {
        console.error('Load state failed', err);
        setStatus('Laden fehlgeschlagen: ' + (err && err.message), true);
        return false;
    });
}

function applyState(record, message) {
    if (netplayBlocked('Spielstand laden')) return false;     // NETPLAY
    if (record.romHash !== romHash) {
        setStatus('Der Spielstand gehört zu einem anderen Spiel', true);
        return false;
    }
    try {
        nes.loadState(record.state);
        if (isFdsGame()) {
            // the state brings its own disk contents and side
            diskTarget = nes.fdsCurrentSide();
            updateDiskButtons();
            saveDisk(true);
        }
        framesSinceSnapshot = 0;
        setStatus(message);
        showOsd(message.toUpperCase());
        return true;
    } catch (err) {
        console.error('Load state failed', err);
        setStatus('Laden fehlgeschlagen: ' + err.message, true);
        return false;
    }
}

function exportState(slot = currentSlot) {
    if (!romHash) {
        setStatus('Load a ROM first', true);
        return Promise.resolve(false);
    }
    const hash = romHash;
    return storeReady.then((store) => store.get(hash, slot)).then((record) => {
        if (!record) {
            setStatus(`Slot ${slot} ist leer, nichts zu exportieren`, true);
            return false;
        }
        record.romHash = record.romHash || hash;
        record.romName = record.romName || romName;
        downloadFile(`${baseName(romName)} - Slot ${slot}.nesstate`, stateFileData(record), 'application/json');
        setStatus(`Slot ${slot} exportiert`);
        return true;
    }, (err) => {
        setStatus('Export fehlgeschlagen: ' + (err && err.message), true);
        return false;
    });
}

// An exported state file: checked against the loaded game, stored in the current slot and loaded
function importStateData(name, bytes) {
    const parsed = parseStateFile(bytesToText(bytes), romHash, romName || '');
    if (parsed.error) {
        setStatus(name + ': ' + parsed.error, true);
        return Promise.resolve(false);
    }
    const record = parsed.record;
    const slot = currentSlot;
    record.slot = slot;
    record.romName = record.romName || romName;
    record.savedAt = record.savedAt || Date.now();
    if (!applyState(record, `Spielstand importiert (Slot ${slot})`)) return Promise.resolve(false);
    return storeReady.then((store) => store.put(record)).then(() => refreshSlots().then(() => true), (err) => {
        setStatus(`Spielstand geladen, aber nicht in Slot ${slot} gespeichert: ` + storageErrorText(err), true);
        return false;
    });
}

function downloadFile(name, data, type) {
    const blob = new Blob([data], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ----------------------------------------------------------------------------
// System controls
// ----------------------------------------------------------------------------
function resetEmulator() {
    if (!nes || !nes.running) return;
    if (netplayActive()) {           // NETPLAY: both sides reset at the same frame
        netplayRequestReset();
        return;
    }
    nes.reset();
    setStatus('Game reset');
}

function togglePause() {
    if (!nes || !nes.running) return;
    if (netplayActive()) {           // NETPLAY: pause and resume both sides together
        netplayTogglePause();
        return;
    }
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

// Dialogs pause a running game and resume it when the last one closes
function pauseForDialog() {
    releaseKeyboard();
    if (nes && nes.running && !nes.paused) {
        dialogPaused = true;
        setPaused(true);
    }
}

function resumeAfterDialog() {
    if (anyDialogOpen()) return;
    if (dialogPaused) {
        dialogPaused = false;
        if (nes && nes.running && nes.paused) setPaused(false);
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
    const wrapper = $('screen-wrapper');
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
    // The status area is hidden on phones; the dialogs show the last message too, errors also appear on screen
    for (const id of ['saves-msg', 'settings-msg']) {
        const m = $(id);
        if (!m) continue;
        m.textContent = message;
        m.classList.toggle('error', isError);
    }
    if (isError) showOsd(message, 4000);
}

// Short message on top of the picture (slot saved, fast-forward on, ...)
function showOsd(text, ms = 1500) {
    osdText = text;
    osdUntil = performance.now() + ms;
    updateOsd(performance.now());
}

function updateOsd(now) {
    let text = '';
    if (rewinding) text = rewindAtStart ? '◀◀ ANFANG ERREICHT' : '◀◀ ZURÜCK';
    else if (ffActive) text = '▶▶ ' + speedLabel();
    else if (netplayWaiting(now)) text = 'WARTE AUF MITSPIELER';      // NETPLAY
    else if (now < osdUntil) text = osdText;
    if (text === osdShown) return;
    osdShown = text;
    const el = $('osd');
    el.textContent = text;
    el.classList.toggle('hidden', !text);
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
