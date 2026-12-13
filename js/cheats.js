// ============================================================================
// Cheats: Game Genie codes (6 / 8 letters) and RAM codes "AAAA:VV".
//
// Game Genie: the cartridge sits between console and ROM and replaces the byte
// the CPU reads from one address in $8000-$FFFF (optionally only if the ROM byte
// equals a compare value). Here that is done by wrapping `mapper.cpuRead` of the
// loaded cartridge: js/cpu.js and js/nes.js call it for every ROM read (opcode,
// operand, data, vectors, DMC), so no core file needs a hook. The wrapper exists
// only while at least one Game Genie code is enabled; without one the mapper is
// untouched and reads cost nothing extra.
//
// RAM codes: the byte at $0000-$07FF is set to the value after every emulated
// frame (nes.ram), see applyFrame().
//
// Cheats are not part of save states: the wrapper lives on the mapper object, the
// RAM cheat only writes into nes.ram. The list is stored per ROM hash in
// localStorage (`nes_cheats_<hash>`). Browser dialog: bottom of this file.
// ============================================================================

const CHEATS_KEY_PREFIX = 'nes_cheats_';
const MAX_CHEATS = 64;
const GG_LETTERS = 'APZLGITYEOXUKSVN';        // letter -> 4-bit value by position

function cheatsKey(hash) {
    return CHEATS_KEY_PREFIX + hash;
}

function hexN(n, digits) {
    return n.toString(16).toUpperCase().padStart(digits, '0');
}

// Decodes a Game Genie code. Returns {kind: 'gg', addr, value, compare (null if none), code} or {error}
function decodeGameGenie(text) {
    const code = String(text || '').toUpperCase().replace(/[\s-]/g, '');
    if (code.length !== 6 && code.length !== 8) return { error: 'Game-Genie-Codes haben 6 oder 8 Buchstaben.' };
    const n = [];
    for (const ch of code) {
        const v = GG_LETTERS.indexOf(ch);
        if (v < 0) return { error: `"${ch}" kommt in Game-Genie-Codes nicht vor (erlaubt: ${GG_LETTERS}).` };
        n.push(v);
    }
    const addr = 0x8000 | ((n[3] & 7) << 12) | ((n[5] & 7) << 8) | ((n[4] & 8) << 8) |
        ((n[2] & 7) << 4) | ((n[1] & 8) << 4) | (n[4] & 7) | (n[3] & 8);
    if (code.length === 6) {
        const value = ((n[1] & 7) << 4) | ((n[0] & 8) << 4) | (n[0] & 7) | (n[5] & 8);
        return { kind: 'gg', addr, value, compare: null, code };
    }
    const value = ((n[1] & 7) << 4) | ((n[0] & 8) << 4) | (n[0] & 7) | (n[7] & 8);
    const compare = ((n[7] & 7) << 4) | ((n[6] & 8) << 4) | (n[6] & 7) | (n[5] & 8);
    return { kind: 'gg', addr, value, compare, code };
}

// "AAAA:VV": address $0000-$07FF (CPU RAM), value $00-$FF. Returns {kind: 'ram', addr, value, code} or {error}
function parseRamCheat(text) {
    const m = /^\s*\$?([0-9A-F]{1,4})\s*:\s*\$?([0-9A-F]{1,2})\s*$/i.exec(String(text || ''));
    if (!m) return { error: 'RAM-Codes haben die Form AAAA:VV (hexadezimal).' };
    const addr = parseInt(m[1], 16), value = parseInt(m[2], 16);
    if (addr > 0x07FF) return { error: 'RAM-Adresse nur von 0000 bis 07FF.' };
    return { kind: 'ram', addr, value, code: hexN(addr, 4) + ':' + hexN(value, 2) };
}

function parseCheatCode(text) {
    return String(text || '').includes(':') ? parseRamCheat(text) : decodeGameGenie(text);
}

class CheatEngine {
    constructor() {
        this.nes = null;
        this.hash = '';
        this.storage = null;
        this.list = [];                  // [{code, desc, on}] (code normalised)
        this.ram = [];                   // enabled RAM cheats [[addr, value]]
        this.hasRam = false;
        this.ggCount = 0;                // enabled Game Genie codes
        this.val = new Int16Array(0x8000).fill(-1);   // replacement byte per address - 0x8000, -1: none
        this.cmp = new Int16Array(0x8000).fill(-1);   // compare byte, -1: always
        this.wrapped = null;             // {mapper, hadOwn, orig} while the wrapper is installed
    }

    // New game (called after every ROM load): reads the stored list and applies it to the new cartridge
    setGame(nes, hash, storage) {
        this.nes = nes;
        this.hash = hash || '';
        this.storage = storage || null;
        this.wrapped = null;             // the previous mapper object is gone, and so is its wrapper
        this.list = this.read();
        this.rebuild();
    }

    read() {
        if (!this.storage || !this.hash) return [];
        try {
            const data = JSON.parse(this.storage.getItem(cheatsKey(this.hash)) || 'null');
            if (!data || data.v !== 1 || !Array.isArray(data.list)) return [];
            const out = [];
            for (const c of data.list) {
                const p = c && typeof c.code === 'string' ? parseCheatCode(c.code) : null;
                if (!p || p.error) continue;
                out.push({ code: p.code, desc: typeof c.desc === 'string' ? c.desc.slice(0, 60) : '', on: c.on !== false });
                if (out.length >= MAX_CHEATS) break;
            }
            return out;
        } catch (err) {
            return [];
        }
    }

    // false if the browser storage refused the write
    save() {
        if (!this.storage || !this.hash) return true;
        try {
            if (this.list.length) this.storage.setItem(cheatsKey(this.hash), JSON.stringify({ v: 1, list: this.list }));
            else this.storage.removeItem(cheatsKey(this.hash));
            return true;
        } catch (err) {
            return false;
        }
    }

    // Adds a code. Returns {ok: true, index} or {ok: false, error}
    add(codeText, desc) {
        const p = parseCheatCode(codeText);
        if (p.error) return { ok: false, error: p.error };
        if (this.list.length >= MAX_CHEATS) return { ok: false, error: 'Zu viele Codes (höchstens ' + MAX_CHEATS + ').' };
        if (this.list.some((c) => c.code === p.code)) return { ok: false, error: 'Dieser Code steht schon in der Liste.' };
        this.list.push({ code: p.code, desc: String(desc || '').trim().slice(0, 60), on: true });
        this.rebuild();
        return { ok: true, index: this.list.length - 1, saved: this.save() };
    }

    setEnabled(index, on) {
        if (!this.list[index]) return false;
        this.list[index].on = !!on;
        this.rebuild();
        return this.save();
    }

    remove(index) {
        if (!this.list[index]) return false;
        this.list.splice(index, 1);
        this.rebuild();
        return this.save();
    }

    get activeCount() {
        return this.ggCount + this.ram.length;
    }

    // Recomputes the patch tables from the enabled codes, installs / removes the ROM read wrapper and applies RAM codes
    rebuild() {
        this.val.fill(-1);
        this.cmp.fill(-1);
        this.ram = [];
        this.ggCount = 0;
        for (const c of this.list) {
            if (!c.on) continue;
            const p = parseCheatCode(c.code);
            if (p.error) continue;
            if (p.kind === 'ram') {
                this.ram.push([p.addr, p.value]);
            } else {
                this.val[p.addr - 0x8000] = p.value;
                this.cmp[p.addr - 0x8000] = p.compare === null ? -1 : p.compare;
                this.ggCount++;
            }
        }
        this.hasRam = this.ram.length > 0;
        this.syncWrapper();
        if (this.hasRam) this.applyFrame();
    }

    syncWrapper() {
        const mapper = this.nes && this.nes.mapper;
        if (this.wrapped && this.wrapped.mapper !== mapper) this.wrapped = null;
        if (this.ggCount > 0 && mapper) {
            if (!this.wrapped) this.wrapped = this.install(mapper);
        } else if (this.wrapped) {
            const { mapper: m, hadOwn, orig } = this.wrapped;
            if (hadOwn) m.cpuRead = orig; else delete m.cpuRead;
            this.wrapped = null;
        }
    }

    install(mapper) {
        const hadOwn = Object.prototype.hasOwnProperty.call(mapper, 'cpuRead');
        const orig = mapper.cpuRead;
        const val = this.val, cmp = this.cmp;       // refilled in place by rebuild(), so the closure stays valid
        mapper.cpuRead = function (addr) {
            const v = orig.call(this, addr);
            if (addr >= 0x8000) {
                const p = val[addr - 0x8000];
                if (p >= 0) {
                    const c = cmp[addr - 0x8000];
                    if (c < 0 || c === v) return p;
                }
            }
            return v;
        };
        return { mapper, hadOwn, orig };
    }

    // RAM cheats: call after every emulated frame
    applyFrame() {
        const ram = this.nes && this.nes.ram;
        if (!ram) return;
        for (const [addr, value] of this.ram) ram[addr] = value;
    }
}

const cheats = new CheatEngine();

// ---------------------------------------------------------------------------
// Dialog (browser UI, uses the globals of js/main.js and js/dialogs.js)
// ---------------------------------------------------------------------------
function initCheatsUi() {
    $('btn-cheats').addEventListener('click', () => openDialog('dlg-cheats'));
    $('btn-cheat-add').addEventListener('click', addCheatFromForm);
    for (const id of ['cheat-code', 'cheat-desc']) {
        $(id).addEventListener('keydown', (e) => {
            if (e.code === 'Enter' || e.code === 'NumpadEnter') {
                e.preventDefault();
                addCheatFromForm();
            }
        });
    }
    updateCheatsButton();
}

function setCheatsMsg(text, isError) {
    const el = $('cheats-msg');
    el.textContent = text;
    el.classList.toggle('error', !!isError);
}

function addCheatFromForm() {
    if (!romHash) {
        setCheatsMsg('Zuerst ein Spiel laden: Codes gehören immer zum geladenen Spiel.', true);
        return;
    }
    const res = cheats.add($('cheat-code').value, $('cheat-desc').value);
    if (!res.ok) {
        setCheatsMsg(res.error, true);
        return;
    }
    $('cheat-code').value = '';
    $('cheat-desc').value = '';
    renderCheatsDialog();
    setCheatsMsg(res.saved ? 'Code hinzugefügt und eingeschaltet.' : 'Code hinzugefügt, aber nicht gespeichert: Browser-Speicher nicht verfügbar.', !res.saved);
}

function cheatDescription(c) {
    const p = parseCheatCode(c.code);
    if (p.error) return '';
    if (p.kind === 'ram') return `RAM $${hexN(p.addr, 4)} = $${hexN(p.value, 2)}`;
    return `ROM $${hexN(p.addr, 4)} = $${hexN(p.value, 2)}` + (p.compare === null ? '' : ` (falls $${hexN(p.compare, 2)})`);
}

function renderCheatsDialog() {
    $('cheats-game').textContent = romHash ? romName : 'Kein Spiel geladen - Codes gehören immer zum geladenen Spiel.';
    $('btn-cheat-add').disabled = !romHash;
    const box = $('cheat-list');
    box.textContent = '';
    cheats.list.forEach((c, i) => {
        const row = document.createElement('div');
        row.className = 'cheat-row' + (c.on ? '' : ' off');
        const label = document.createElement('label');
        label.className = 'cheat-label';
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.id = 'cheat-on-' + i;
        check.checked = c.on;
        check.addEventListener('change', (e) => {
            if (!cheats.setEnabled(i, !!e.target.checked)) setCheatsMsg('Nicht gespeichert: Browser-Speicher nicht verfügbar.', true);
            else setCheatsMsg('');
            renderCheatsDialog();
        });
        const text = document.createElement('span');
        text.className = 'cheat-text';
        text.textContent = `${c.code}  ${c.desc ? '- ' + c.desc : ''}`.trim() + '  [' + cheatDescription(c) + ']';
        label.appendChild(check);
        label.appendChild(text);
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'sys-btn cheat-del';
        del.id = 'cheat-del-' + i;
        del.textContent = 'ENTF';
        del.title = 'Code löschen';
        del.addEventListener('click', () => {
            cheats.remove(i);
            renderCheatsDialog();
            setCheatsMsg('Code gelöscht.');
        });
        row.appendChild(label);
        row.appendChild(del);
        box.appendChild(row);
    });
    $('cheats-empty').classList.toggle('hidden', cheats.list.length > 0);
    updateCheatsButton();
}

function updateCheatsButton() {
    const n = cheats.activeCount;
    $('btn-cheats').textContent = n ? `CHEATS (${n})` : 'CHEATS';
}
