// Shared loader: runs the emulator core (js/palette.js ... js/nes.js, not main.js)
// inside a vm context with a minimal fake DOM. Used by headless.js and testroms.js.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const JS_FILES = ['palette', 'cpu', 'ppu', 'apu', 'mappers', 'mappers2', 'mappers3', 'mappers4', 'controller', 'nes'].map(f => 'js/' + f + '.js');

// Concatenated source of the core from js/ (a bundle that exposes globalThis.__NES).
function loadJsSource(root = ROOT) {
    const code = JS_FILES.map(f => fs.readFileSync(path.join(root, f), 'utf8')).join('\n;\n');
    return code + '\n;globalThis.__NES = NES;\n';
}

function makeContext() {
    const noop = () => {};
    const el = () => new Proxy(function () {}, { get: (t, k) => (k === 'style' ? {} : noop), set: () => true });
    const sandbox = {
        console,
        performance,
        localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
        document: { getElementById: el, createElement: el, addEventListener: noop },
        setTimeout, clearTimeout,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    return vm.createContext(sandbox);
}

// Fresh, independent NES instance (own vm context) from a source bundle.
function newNES(code) {
    const ctx = makeContext();
    vm.runInContext(code, ctx, { filename: 'nes-bundle.js' });
    const nes = new ctx.__NES();
    // Accuracy options for whole test runs: NES_ALIGNMENT=0..3 (CPU/PPU clock phase), NES_OAM_CORRUPTION=1
    if (process.env.NES_ALIGNMENT) nes.setAlignment(Number(process.env.NES_ALIGNMENT));
    if (process.env.NES_OAM_CORRUPTION === '1') nes.ppu.oamCorruption = true;
    return nes;
}

module.exports = { ROOT, JS_FILES, loadJsSource, makeContext, newNES };
