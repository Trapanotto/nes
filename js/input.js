// ============================================================================
// Input bindings (front end, no DOM): which keyboard keys and gamepad buttons
// drive which NES button of player 1 / player 2 and which hotkey.
// Stored in localStorage (`nes_bindings`); the built-in defaults are the
// classic layout (arrows / Z / X / Enter / Shift, IJKL / G / H / T / Y, ...).
// ============================================================================

// NES button bit indices
const BTN = { A: 0, B: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7 };

const BINDINGS_KEY = 'nes_bindings';

// group: 'p1' | 'p2' (NES buttons, `bit`) or 'sys' (hotkeys; `hold`: acts while held, else once per press)
const INPUT_ACTIONS = [
    { id: 'p1.up', group: 'p1', bit: BTN.UP, label: 'OBEN' },
    { id: 'p1.down', group: 'p1', bit: BTN.DOWN, label: 'UNTEN' },
    { id: 'p1.left', group: 'p1', bit: BTN.LEFT, label: 'LINKS' },
    { id: 'p1.right', group: 'p1', bit: BTN.RIGHT, label: 'RECHTS' },
    { id: 'p1.b', group: 'p1', bit: BTN.B, label: 'B' },
    { id: 'p1.a', group: 'p1', bit: BTN.A, label: 'A' },
    { id: 'p1.select', group: 'p1', bit: BTN.SELECT, label: 'SELECT' },
    { id: 'p1.start', group: 'p1', bit: BTN.START, label: 'START' },
    { id: 'p2.up', group: 'p2', bit: BTN.UP, label: 'OBEN' },
    { id: 'p2.down', group: 'p2', bit: BTN.DOWN, label: 'UNTEN' },
    { id: 'p2.left', group: 'p2', bit: BTN.LEFT, label: 'LINKS' },
    { id: 'p2.right', group: 'p2', bit: BTN.RIGHT, label: 'RECHTS' },
    { id: 'p2.b', group: 'p2', bit: BTN.B, label: 'B' },
    { id: 'p2.a', group: 'p2', bit: BTN.A, label: 'A' },
    { id: 'p2.select', group: 'p2', bit: BTN.SELECT, label: 'SELECT' },
    { id: 'p2.start', group: 'p2', bit: BTN.START, label: 'START' },
    { id: 'pause', group: 'sys', label: 'PAUSE' },
    { id: 'reset', group: 'sys', label: 'RESET' },
    { id: 'mute', group: 'sys', label: 'TON AUS/AN' },
    { id: 'fullscreen', group: 'sys', label: 'VOLLBILD' },
    { id: 'save', group: 'sys', label: 'SPEICHERN' },
    { id: 'load', group: 'sys', label: 'LADEN' },
    { id: 'slotPrev', group: 'sys', label: 'SLOT -' },
    { id: 'slotNext', group: 'sys', label: 'SLOT +' },
    { id: 'ffHold', group: 'sys', label: 'SCHNELL (HALTEN)', hold: true },
    { id: 'ffToggle', group: 'sys', label: 'SCHNELL AN/AUS' },
    { id: 'rewind', group: 'sys', label: 'ZURÜCK (HALTEN)', hold: true },
    { id: 'screenshot', group: 'sys', label: 'SCREENSHOT' },
    { id: 'record', group: 'sys', label: 'AUFNAHME AN/AUS' },
    { id: 'debugger', group: 'sys', label: 'DEBUGGER' }
];

const INPUT_ACTION_BY_ID = {};
for (const a of INPUT_ACTIONS) INPUT_ACTION_BY_ID[a.id] = a;

const DEFAULT_KEY_BINDINGS = {
    'p1.up': ['ArrowUp'], 'p1.down': ['ArrowDown'], 'p1.left': ['ArrowLeft'], 'p1.right': ['ArrowRight'],
    'p1.b': ['KeyZ'], 'p1.a': ['KeyX'], 'p1.select': ['ShiftLeft', 'ShiftRight'], 'p1.start': ['Enter'],
    'p2.up': ['KeyI'], 'p2.down': ['KeyK'], 'p2.left': ['KeyJ'], 'p2.right': ['KeyL'],
    'p2.b': ['KeyG'], 'p2.a': ['KeyH'], 'p2.select': ['KeyY'], 'p2.start': ['KeyT'],
    pause: ['KeyP'], reset: ['KeyR'], mute: ['KeyM'], fullscreen: ['KeyF'], save: ['F2'], load: ['F4'],
    slotPrev: ['Comma'], slotNext: ['Period'], ffHold: ['Tab'], ffToggle: ['KeyV'], rewind: ['Backspace'],
    screenshot: ['F9'], record: ['F8'], debugger: ['F6']
};

// Standard Gamepad mapping: 0 = A (bottom), 2 = X (left), 8/9 = Back/Start, 12-15 = D-pad, 4/5 = LB/RB.
// The left stick always works as D-pad in addition.
const DEFAULT_PAD_BINDINGS = {
    'p1.up': [12], 'p1.down': [13], 'p1.left': [14], 'p1.right': [15],
    'p1.b': [2], 'p1.a': [0], 'p1.select': [8], 'p1.start': [9],
    'p2.up': [12], 'p2.down': [13], 'p2.left': [14], 'p2.right': [15],
    'p2.b': [2], 'p2.a': [0], 'p2.select': [8], 'p2.start': [9],
    rewind: [4], ffHold: [5]
};

const KEY_LABELS = {
    ArrowUp: '▲', ArrowDown: '▼', ArrowLeft: '◀', ArrowRight: '▶',
    ShiftLeft: 'SHIFT L', ShiftRight: 'SHIFT R', ControlLeft: 'STRG L', ControlRight: 'STRG R',
    AltLeft: 'ALT', AltRight: 'ALT GR', Enter: 'ENTER', NumpadEnter: 'NUM ENTER', Space: 'LEER',
    Tab: 'TAB', Backspace: '⌫', Escape: 'ESC', Delete: 'ENTF', Insert: 'EINFG', Home: 'POS1', End: 'ENDE',
    PageUp: 'BILD ▲', PageDown: 'BILD ▼', CapsLock: 'CAPS', Comma: ',', Period: '.', Slash: '-',
    Minus: 'ß', Equal: '´', Semicolon: 'Ö', Quote: 'Ä', BracketLeft: 'Ü', BracketRight: '+',
    Backslash: '#', Backquote: '^', IntlBackslash: '<'
};

const PAD_LABELS = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'BACK', 'START', 'L3', 'R3', 'D▲', 'D▼', 'D◀', 'D▶', 'HOME'];

function keyLabel(code) {
    if (!code) return '-';
    if (KEY_LABELS[code]) return KEY_LABELS[code];
    let m = /^Key([A-Z])$/.exec(code);
    if (m) return m[1];
    m = /^Digit(\d)$/.exec(code);
    if (m) return m[1];
    m = /^Numpad(.+)$/.exec(code);
    if (m) return 'NUM ' + m[1].toUpperCase();
    return code.toUpperCase();
}

function padLabel(index) {
    return index >= 0 && index < PAD_LABELS.length ? PAD_LABELS[index] : 'TASTE ' + index;
}

function actionTitle(id) {
    const a = INPUT_ACTION_BY_ID[id];
    if (!a) return id;
    if (a.group === 'p1') return 'SPIELER 1 ' + a.label;
    if (a.group === 'p2') return 'SPIELER 2 ' + a.label;
    return a.label;
}

// Two pad bindings collide when they can be pressed on the same pad: player 1 and player 2 use different
// pads, hotkeys listen on every pad.
function padScopesOverlap(a, b) {
    const ga = INPUT_ACTION_BY_ID[a].group, gb = INPUT_ACTION_BY_ID[b].group;
    return ga === gb || ga === 'sys' || gb === 'sys';
}

class InputBindings {
    constructor(storage) {
        this.storage = storage || null;
        this.keys = {};
        this.pads = {};
        this.keyIndex = new Map();     // code -> action id
        this.setDefaults();
    }

    setDefaults() {
        for (const a of INPUT_ACTIONS) {
            this.keys[a.id] = (DEFAULT_KEY_BINDINGS[a.id] || []).slice();
            this.pads[a.id] = (DEFAULT_PAD_BINDINGS[a.id] || []).slice();
        }
        this.rebuild();
    }

    // Reads the stored bindings; actions missing in the stored data keep their defaults
    load() {
        this.setDefaults();
        if (!this.storage) return false;
        let data;
        try {
            const text = this.storage.getItem(BINDINGS_KEY);
            if (!text) return false;
            data = JSON.parse(text);
        } catch (err) {
            return false;
        }
        if (!data || data.v !== 1) return false;
        for (const a of INPUT_ACTIONS) {
            const k = data.keys && data.keys[a.id];
            if (Array.isArray(k) && k.every((c) => typeof c === 'string')) this.keys[a.id] = k.slice(0, 4);
            const p = data.pads && data.pads[a.id];
            if (Array.isArray(p) && p.every((i) => Number.isInteger(i) && i >= 0 && i < 64)) this.pads[a.id] = p.slice(0, 4);
        }
        this.rebuild();
        return true;
    }

    save() {
        if (!this.storage) return true;
        try {
            this.storage.setItem(BINDINGS_KEY, JSON.stringify({ v: 1, keys: this.keys, pads: this.pads }));
            return true;
        } catch (err) {
            return false;
        }
    }

    rebuild() {
        this.keyIndex.clear();
        for (const a of INPUT_ACTIONS) {
            for (const code of this.keys[a.id]) if (!this.keyIndex.has(code)) this.keyIndex.set(code, a.id);
        }
    }

    actionForKey(code) {
        return this.keyIndex.get(code) || null;
    }

    // Binds `code` as the only key of action `id`; the key is taken away from any other action.
    // Returns the ids of the actions that lost it.
    bindKey(id, code) {
        const removed = [];
        for (const a of INPUT_ACTIONS) {
            if (a.id === id) continue;
            const list = this.keys[a.id];
            const i = list.indexOf(code);
            if (i >= 0) { list.splice(i, 1); removed.push(a.id); }
        }
        this.keys[id] = [code];
        this.rebuild();
        return removed;
    }

    bindPad(id, index) {
        const removed = [];
        for (const a of INPUT_ACTIONS) {
            if (a.id === id || !padScopesOverlap(a.id, id)) continue;
            const list = this.pads[a.id];
            const i = list.indexOf(index);
            if (i >= 0) { list.splice(i, 1); removed.push(a.id); }
        }
        this.pads[id] = [index];
        return removed;
    }

    clearKey(id) { this.keys[id] = []; this.rebuild(); }
    clearPad(id) { this.pads[id] = []; }

    isDefault() {
        return INPUT_ACTIONS.every((a) =>
            JSON.stringify(this.keys[a.id]) === JSON.stringify(DEFAULT_KEY_BINDINGS[a.id] || []) &&
            JSON.stringify(this.pads[a.id]) === JSON.stringify(DEFAULT_PAD_BINDINGS[a.id] || []));
    }

    keyText(id) {
        const list = this.keys[id] || [];
        return list.length ? list.map(keyLabel).join(' / ') : '-';
    }

    padText(id) {
        const list = this.pads[id] || [];
        return list.length ? list.map(padLabel).join(' / ') : '-';
    }

    // NES button mask of one player from one gamepad (Gamepad API object); the left stick is the D-pad too
    padMask(player, pad, deadZone) {
        const group = player === 0 ? 'p1' : 'p2';
        let mask = 0;
        for (const a of INPUT_ACTIONS) {
            if (a.group !== group) continue;
            for (const index of this.pads[a.id]) {
                const b = pad.buttons[index];
                if (b && b.pressed) mask |= 1 << a.bit;
            }
        }
        const x = pad.axes[0] || 0;
        const y = pad.axes[1] || 0;
        if (x < -deadZone) mask |= 1 << BTN.LEFT;
        if (x > deadZone) mask |= 1 << BTN.RIGHT;
        if (y < -deadZone) mask |= 1 << BTN.UP;
        if (y > deadZone) mask |= 1 << BTN.DOWN;
        return mask;
    }

    // Hotkey ids whose pad button is pressed on any of `pads`
    padHotkeys(pads) {
        const out = [];
        for (const a of INPUT_ACTIONS) {
            if (a.group !== 'sys') continue;
            const list = this.pads[a.id];
            if (!list.length) continue;
            if (pads.some((pad) => list.some((i) => pad.buttons[i] && pad.buttons[i].pressed))) out.push(a.id);
        }
        return out;
    }
}
