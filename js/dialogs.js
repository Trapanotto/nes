// ============================================================================
// Dialogs and display options (browser UI, uses the globals of js/main.js)
//  * EINSTELLUNGEN: key / gamepad bindings (press-to-bind), display options,
//    volume, fast-forward speed, rewind length
//  * SPIELSTÄNDE: slots of the current game, state files, .sav, FDS disk
//  * display: aspect ratio, integer scaling, smoothing, scanlines, overscan
//  (the cheats, debugger, netplay and barcode dialogs are opened here too; their code is in
//  js/cheats.js / js/debugger.js / js/netplay.js / js/main.js)
// ============================================================================

const DISPLAY_KEY = 'nes_display';
const DISPLAY_DEFAULTS = { aspect: 'square', integer: false, smooth: false, scanlines: false, overscan: false };
const DIALOG_IDS = ['dlg-settings', 'dlg-saves', 'dlg-cheats', 'dlg-debug', 'dlg-netplay', 'dlg-barcode', 'dlg-more'];
// "MEHR" dialog of the mobile layout: its buttons press the sidebar button of the same name
const MORE_BUTTONS = ['btn-cheats', 'btn-debug', 'btn-screenshot', 'btn-record', 'btn-barcode', 'btn-speech'];
const MODIFIER_CODES = ['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight'];

let display = Object.assign({}, DISPLAY_DEFAULTS);
const slotOptions = [];      // <option> elements of the sidebar slot select

// Sidebar key legend: element id -> actions shown there (text stays as in the HTML while unchanged)
const LEGEND = {
    'key-p1-dpad': ['p1.up', 'p1.left', 'p1.down', 'p1.right'],
    'key-p1-ba': ['p1.b', 'p1.a'],
    'key-p1-start': ['p1.start'],
    'key-p1-select': ['p1.select'],
    'key-p2-dpad': ['p2.up', 'p2.left', 'p2.down', 'p2.right'],
    'key-p2-ba': ['p2.b', 'p2.a'],
    'key-p2-start': ['p2.start'],
    'key-p2-select': ['p2.select'],
    'key-pause': ['pause'],
    'key-reset': ['reset'],
    'key-mute': ['mute'],
    'key-fullscreen': ['fullscreen'],
    'key-save': ['save'],
    'key-load': ['load'],
    'key-ff': ['ffHold'],
    'key-rewind': ['rewind']
};
const legendDefaults = {};

function initDialogs() {
    loadDisplay();
    applyDisplay();
    window.addEventListener('resize', updateIntegerScale);
    document.addEventListener('fullscreenchange', updateIntegerScale);
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(updateIntegerScale).observe($('screen-wrapper'));

    for (const id of ['btn-settings', 'btn-settings-mobile']) $(id).addEventListener('click', () => openDialog('dlg-settings'));
    for (const id of ['btn-saves', 'btn-saves-mobile']) $(id).addEventListener('click', () => openDialog('dlg-saves'));
    $('btn-more-mobile').addEventListener('click', () => openDialog('dlg-more'));
    for (const id of MORE_BUTTONS) {
        $(id + '-mobile').addEventListener('click', () => {
            closeDialog('dlg-more');
            $(id === 'btn-speech' ? 'speech-file' : id).click();        // btn-speech is the label of the file input
        });
    }
    for (const id of DIALOG_IDS) {
        const dlg = $(id);
        $(id + '-close').addEventListener('click', () => closeDialog(id));
        dlg.addEventListener('close', () => {
            cancelCapture();
            resumeAfterDialog();
        });
        dlg.addEventListener('cancel', (e) => {
            if (bindCapture) e.preventDefault();      // Esc while binding only cancels the binding
        });
    }

    // Settings: tabs
    for (const name of ['controls', 'display', 'options']) {
        $('tab-' + name).addEventListener('click', () => showSettingsPanel(name));
    }
    buildBindingTable();
    $('btn-bind-reset').addEventListener('click', () => {
        cancelCapture();
        bindings.setDefaults();
        bindings.save();
        renderBindings();
        setBindHint('Standardbelegung wiederhergestellt.');
    });

    // Settings: display
    $('opt-aspect').addEventListener('change', (e) => setDisplayOption('aspect', e.target.value === 'tv' ? 'tv' : 'square'));
    for (const key of ['integer', 'smooth', 'scanlines', 'overscan']) {
        $('opt-' + key).addEventListener('change', (e) => setDisplayOption(key, !!e.target.checked));
    }

    // Settings: sound and speed
    $('opt-volume').addEventListener('input', (e) => setVolume(e.target.value / 100));
    $('opt-ff').addEventListener('change', (e) => setFastForwardSpeed(e.target.value));
    $('opt-rewind').addEventListener('change', (e) => {
        setRewindSeconds(e.target.value);
        renderOptions();
    });

    $('opt-alignment').addEventListener('change', (e) => setCpuPpuAlignment(e.target.value));
    $('opt-oamcorrupt').addEventListener('change', (e) => setOamCorruption(!!e.target.checked));

    // Save states dialog
    buildSlotRows();
    $('btn-state-import').addEventListener('click', () => $('state-file').click());
    $('state-file').addEventListener('change', (e) => takeFile(e, importStateData));
    $('btn-sav-export').addEventListener('click', exportBattery);
    $('btn-sav-import').addEventListener('click', () => $('sav-file').click());
    $('sav-file').addEventListener('change', (e) => takeFile(e, importBatteryData));
    $('btn-disk-export').addEventListener('click', exportDisk);
    $('btn-disk-import').addEventListener('click', () => $('disk-file').click());
    $('disk-file').addEventListener('change', (e) => takeFile(e, importDiskData));

    // Sidebar slot select
    const select = $('slot-select');
    for (let slot = 1; slot <= SLOT_COUNT; slot++) {
        const opt = document.createElement('option');
        opt.value = String(slot);
        select.appendChild(opt);
        slotOptions.push(opt);
    }

    for (const id of Object.keys(LEGEND)) legendDefaults[id] = $(id).textContent;
    updateControlsText();
}

function takeFile(e, handler) {
    const input = e.target;
    const file = input.files && input.files[0];
    input.value = '';
    if (file) readFile(file, (buffer) => handler(file.name, new Uint8Array(buffer)));
}

// ---- dialogs ----
function anyDialogOpen() {
    return DIALOG_IDS.some((id) => {
        const d = $(id);
        return !!(d && d.open);
    });
}

function openDialog(id) {
    const dlg = $(id);
    if (dlg.open) return;
    pauseForDialog();
    if (id === 'dlg-settings') {
        renderBindings();
        renderDisplayOptions();
        renderOptions();
        $('settings-msg').textContent = '';
    } else if (id === 'dlg-cheats') {
        renderCheatsDialog();
        setCheatsMsg('');
    } else if (id === 'dlg-debug') {
        setDebugMsg('');
        renderDebugger();
    } else if (id === 'dlg-netplay') {
        renderNetplayDialog();
    } else if (id === 'dlg-barcode') {
        renderBarcodeDialog();            // js/main.js
    } else if (id === 'dlg-more') {
        renderMoreDialog();
    } else {
        renderSavesDialog();
        $('saves-msg').textContent = '';
        refreshSlots();
    }
    if (dlg.showModal) dlg.showModal();
    else { dlg.open = true; dlg.setAttribute('open', ''); }
}

// Label, state and visibility as the sidebar buttons have them right now
function renderMoreDialog() {
    for (const id of MORE_BUTTONS) {
        const from = $(id), to = $(id + '-mobile');
        to.textContent = from.textContent;
        to.title = from.title;
        to.disabled = !!from.disabled;
        to.classList.toggle('hidden', from.classList.contains('hidden'));
    }
}

function closeDialog(id) {
    const dlg = $(id);
    if (!dlg.open) return;
    if (dlg.close) dlg.close();
    else {
        dlg.open = false;
        dlg.removeAttribute('open');
        dlg.dispatchEvent(new Event('close'));
    }
}

function showSettingsPanel(name) {
    cancelCapture();
    for (const n of ['controls', 'display', 'options']) {
        $('panel-' + n).classList.toggle('hidden', n !== name);
        $('tab-' + n).classList.toggle('active', n === name);
        $('tab-' + n).setAttribute('aria-selected', n === name ? 'true' : 'false');
    }
}

// ---- key / gamepad bindings ----
function buildBindingTable() {
    const table = $('bind-table');
    const groups = [['p1', 'SPIELER 1'], ['p2', 'SPIELER 2'], ['sys', 'SYSTEM']];
    for (const [group, title] of groups) {
        const head = document.createElement('div');
        head.className = 'bind-head';
        head.textContent = title;
        table.appendChild(head);
        for (const a of INPUT_ACTIONS) {
            if (a.group !== group) continue;
            const row = document.createElement('div');
            row.className = 'bind-row';
            const label = document.createElement('span');
            label.className = 'bind-label';
            label.textContent = a.label;
            row.appendChild(label);
            for (const kind of ['key', 'pad']) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'sys-btn bind-btn';
                btn.id = `bind-${kind}-${a.id}`;
                btn.title = (kind === 'key' ? 'Taste' : 'Gamepad-Taste') + ' für ' + actionTitle(a.id) + ' festlegen';
                btn.addEventListener('click', () => startCapture(a.id, kind));
                row.appendChild(btn);
            }
            table.appendChild(row);
        }
    }
}

function renderBindings() {
    for (const a of INPUT_ACTIONS) {
        const capturing = (kind) => bindCapture && bindCapture.id === a.id && bindCapture.kind === kind;
        const keyBtn = $(`bind-key-${a.id}`), padBtn = $(`bind-pad-${a.id}`);
        keyBtn.textContent = capturing('key') ? 'TASTE?' : bindings.keyText(a.id);
        padBtn.textContent = capturing('pad') ? 'PAD?' : bindings.padText(a.id);
        keyBtn.classList.toggle('capturing', capturing('key'));
        padBtn.classList.toggle('capturing', capturing('pad'));
    }
    updateControlsText();
}

function setBindHint(text, isError) {
    const el = $('bind-hint');
    el.textContent = text;
    el.classList.toggle('error', !!isError);
}

function startCapture(id, kind) {
    bindCapture = { id, kind, baseline: null };
    renderBindings();
    setBindHint((kind === 'key' ? 'Neue Taste für ' : 'Gamepad-Taste für ') + actionTitle(id) +
        ' drücken. ESC = abbrechen, ENTF = Belegung löschen.');
}

function cancelCapture(message) {
    if (!bindCapture) return;
    bindCapture = null;
    renderBindings();
    if (message) setBindHint(message);
}

function removedText(removed) {
    return removed.length ? ' Vorher belegt bei ' + removed.map(actionTitle).join(', ') + ' - dort entfernt.' : '';
}

function handleCaptureKey(e) {
    e.preventDefault();
    if (e.stopPropagation) e.stopPropagation();
    if (e.repeat) return;
    const { id, kind } = bindCapture;
    if (e.code === 'Escape') {
        cancelCapture('Abgebrochen.');
        return;
    }
    if (e.code === 'Delete') {
        if (kind === 'key') bindings.clearKey(id); else bindings.clearPad(id);
        bindings.save();
        cancelCapture(actionTitle(id) + ': Belegung gelöscht.');
        return;
    }
    if (kind !== 'key') return;            // waiting for a gamepad button
    if (MODIFIER_CODES.includes(e.code) || !e.code) {
        setBindHint('Strg, Alt und die System-Taste können nicht belegt werden. Andere Taste drücken oder ESC.', true);
        return;
    }
    const removed = bindings.bindKey(id, e.code);
    const saved = bindings.save();
    cancelCapture(`${actionTitle(id)} = ${keyLabel(e.code)}.` + removedText(removed) +
        (saved ? '' : ' (Nicht gespeichert: Browser-Speicher nicht verfügbar.)'));
}

// Called from pollGamepads while a pad button is awaited: the first button pressed after the start
function checkPadCapture(pads) {
    const pressed = new Set();
    pads.forEach((pad, p) => pad.buttons.forEach((b, i) => { if (b && b.pressed) pressed.add(p + ':' + i); }));
    const cap = bindCapture;
    if (!cap.baseline) {
        cap.baseline = pressed;            // buttons already held when the capture started do not count
        return;
    }
    for (const k of Array.from(cap.baseline)) if (!pressed.has(k)) cap.baseline.delete(k);
    for (const k of pressed) {
        if (cap.baseline.has(k)) continue;
        const index = parseInt(k.split(':')[1], 10);
        const removed = bindings.bindPad(cap.id, index);
        bindings.save();
        cancelCapture(`${actionTitle(cap.id)} = Gamepad ${padLabel(index)}.` + removedText(removed));
        return;
    }
}

function updateControlsText() {
    for (const [id, actions] of Object.entries(LEGEND)) {
        const el = $(id);
        if (!el) continue;
        const unchanged = actions.every((a) => JSON.stringify(bindings.keys[a]) === JSON.stringify(DEFAULT_KEY_BINDINGS[a] || []));
        if (unchanged) {
            el.textContent = legendDefaults[id];
            continue;
        }
        const labels = actions.map((a) => (bindings.keys[a].length ? keyLabel(bindings.keys[a][0]) : '-'));
        if (actions.length === 4) el.textContent = labels.every((l) => l.length === 1) ? labels.join('') : labels.join(' ');
        else el.textContent = labels.join(' / ');
    }
}

// ---- display options ----
function loadDisplay() {
    display = Object.assign({}, DISPLAY_DEFAULTS);
    try {
        const d = JSON.parse(localStorage.getItem(DISPLAY_KEY) || 'null');
        if (d) {
            if (d.aspect === 'tv' || d.aspect === 'square') display.aspect = d.aspect;
            for (const k of ['integer', 'smooth', 'scanlines', 'overscan']) if (typeof d[k] === 'boolean') display[k] = d[k];
        }
    } catch (err) {
        // defaults
    }
}

function setDisplayOption(key, value) {
    display[key] = value;
    try {
        localStorage.setItem(DISPLAY_KEY, JSON.stringify(display));
    } catch (err) {
        console.warn('Display options not stored', err);
    }
    applyDisplay();
}

// Overscan hidden: the canvas has 224 rows and the frame is drawn 8 rows higher
function displayRowOffset() {
    return display.overscan ? -8 : 0;
}

function applyDisplay() {
    const rows = display.overscan ? 224 : 240;
    const par = display.aspect === 'tv' ? 8 / 7 : 1;       // TV: NES pixels are 8:7 wide
    if (canvas.height !== rows) canvas.height = rows;
    const wrap = $('screen-wrapper');
    wrap.style.setProperty('--ar', (256 * par / rows).toFixed(6));
    wrap.style.setProperty('--rows', String(rows));
    canvas.classList.toggle('smooth', display.smooth);
    $('screen-box').classList.toggle('scanlines', display.scanlines);
    updateIntegerScale();
    if (nes && nes.running) drawFrame();
}

// Integer scaling: the largest whole number of device pixels per NES row that fits; the width follows the
// aspect ratio (with 8:7 pixels only the height can be an exact multiple)
function updateIntegerScale() {
    const box = $('screen-box');
    const wrap = $('screen-wrapper');
    const clear = () => {
        box.style.width = '';
        box.style.height = '';
        box.classList.remove('integer');
    };
    if (!display.integer) {
        clear();
        return;
    }
    const w = wrap.clientWidth, h = wrap.clientHeight;
    if (!(w > 0 && h > 0)) {
        clear();
        return;
    }
    const dpr = window.devicePixelRatio || 1;
    const rows = display.overscan ? 224 : 240;
    const ar = 256 * (display.aspect === 'tv' ? 8 / 7 : 1) / rows;
    const k = Math.floor(Math.min(h * dpr / rows, w * dpr / (rows * ar)));
    if (k < 1) {
        clear();
        return;
    }
    const height = k * rows / dpr;
    box.style.height = height + 'px';
    box.style.width = (height * ar) + 'px';
    box.classList.add('integer');
}

function renderDisplayOptions() {
    $('opt-aspect').value = display.aspect;
    for (const k of ['integer', 'smooth', 'scanlines', 'overscan']) $('opt-' + k).checked = display[k];
}

function renderOptions() {
    $('opt-volume').value = String(Math.round(volume * 100));
    $('opt-ff').value = ffSpeed;
    $('opt-rewind').value = String(rewindSeconds);
    $('opt-alignment').value = String(cpuPpuAlignment);
    $('opt-oamcorrupt').checked = oamCorruption;
    const s = rewindStats();
    $('rewind-info').textContent = rewindSeconds ?
        `Puffer: ${s.seconds.toFixed(1).replace('.', ',')} s, ${(s.bytes / 1048576).toFixed(1).replace('.', ',')} MB` :
        'Zurückspulen ist aus.';
}

// ---- save states ----
function slotText(slot, short) {
    const info = slotInfo.find((s) => s.slot === slot);
    if (!info) return 'LEER';
    const text = formatSavedAt(info.savedAt);
    return short && info.savedAt ? text.replace(/\.\d{4} /, '. ') : text;     // "11.12. 14:03" in the select
}

function buildSlotRows() {
    const list = $('slot-list');
    for (let slot = 1; slot <= SLOT_COUNT; slot++) {
        const row = document.createElement('div');
        row.className = 'slot-row';
        row.id = 'slot-row-' + slot;
        const pick = document.createElement('button');
        pick.type = 'button';
        pick.className = 'sys-btn slot-pick';
        pick.id = 'slot-pick-' + slot;
        pick.title = 'Slot ' + slot + ' als aktuellen Slot wählen (F2/F4)';
        pick.addEventListener('click', () => selectSlot(slot));
        row.appendChild(pick);
        const actions = [['save', 'SICHERN', () => { selectSlot(slot); saveState(slot); }],
            ['load', 'LADEN', () => { selectSlot(slot); loadState(slot); }],
            ['export', 'EXPORT', () => exportState(slot)]];
        for (const [name, text, fn] of actions) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'sys-btn slot-btn';
            btn.id = `slot-${name}-${slot}`;
            btn.textContent = text;
            btn.addEventListener('click', fn);
            row.appendChild(btn);
        }
        list.appendChild(row);
    }
}

function renderSlots() {
    const select = $('slot-select');
    slotOptions.forEach((opt, i) => {
        opt.textContent = `SLOT ${i + 1} · ${slotText(i + 1, true)}`;
    });
    select.value = String(currentSlot);
    for (let slot = 1; slot <= SLOT_COUNT; slot++) {
        const pick = $('slot-pick-' + slot);
        if (!pick) continue;
        const used = slotInfo.some((s) => s.slot === slot);
        pick.textContent = `SLOT ${slot}: ${slotText(slot, false)}`;
        $('slot-row-' + slot).classList.toggle('current', slot === currentSlot);
        pick.setAttribute('aria-pressed', slot === currentSlot ? 'true' : 'false');
        $('slot-save-' + slot).disabled = !romHash;
        $('slot-load-' + slot).disabled = !romHash || !used || netplayActive();     // NETPLAY: no loading in a session
        $('slot-export-' + slot).disabled = !romHash || !used;
    }
}

function renderSavesDialog() {
    $('saves-game').textContent = romHash ? romName : 'Kein Spiel geladen - Spielstände gehören immer zum geladenen Spiel.';
    $('saves-store').textContent = stateStore ?
        (stateStore.kind === 'indexedDB' ? 'Gespeichert in IndexedDB.' : 'Gespeichert im localStorage (IndexedDB nicht verfügbar).') : '';
    $('btn-state-import').disabled = !romHash || netplayActive();                  // NETPLAY
    const battery = hasBatterySram();
    $('btn-sav-export').disabled = !battery;
    $('btn-sav-import').disabled = !battery;
    $('sav-note').textContent = battery ? 'Rohdaten des Batterie-RAMs, austauschbar mit anderen Emulatoren.' :
        (romHash ? 'Dieses Spiel hat keinen Batteriespeicher.' : '');
    $('disk-section').classList.toggle('hidden', !isFdsGame());
    renderSlots();
}
