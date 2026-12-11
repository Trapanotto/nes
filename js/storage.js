// ============================================================================
// Save-state slots (front end, no DOM).
//
// A slot record is { v: 1, romHash, romName, slot, savedAt (ms, or null for an
// old save), state } where `state` is nes.saveState().
//
// Backends (both Promise based, same interface):
//  * IndexedDB (database `nes-emulator`, store `states`, key "<romHash>:<slot>")
//    - preferred: states are 70 KB (plain) to 270 KB (MMC5) as JSON, so a few
//    slots for a few games would overflow the ~5 MB of localStorage, which on
//    file:// is shared by every page. IndexedDB stores the objects directly and
//    has a much larger quota; it works on file:// in Chrome, Edge and Firefox.
//  * localStorage - fallback when IndexedDB is missing or cannot be opened.
//    Slot 1 is `nes_state_<hash>` (the key of the old single save state, so old
//    saves simply are slot 1), slot n > 1 is `nes_state_<hash>_<n>`.
// With IndexedDB, an old `nes_state_<hash>` is moved into slot 1 (if that slot
// is still empty) the first time the game is loaded.
// ============================================================================

const SLOT_COUNT = 8;
const STATE_FILE_FORMAT = 'nes-js-savestate';

function legacyStateKey(hash) {
    return 'nes_state_' + hash;
}

function localSlotKey(hash, slot) {
    return slot === 1 ? legacyStateKey(hash) : 'nes_state_' + hash + '_' + slot;
}

// Accepts a new slot record or an old bare state ({...state, romHash}); returns a record or null
function normalizeSlotRecord(data, slot) {
    if (!data || typeof data !== 'object') return null;
    if (data.v === 1 && data.state && typeof data.state === 'object') {
        return { v: 1, romHash: data.romHash, romName: data.romName || '', slot, savedAt: data.savedAt || null, state: data.state };
    }
    if (data.cpu && data.ppu) {      // old single save: the state itself, romHash inside
        return { v: 1, romHash: data.romHash, romName: '', slot, savedAt: null, state: data };
    }
    return null;
}

class LocalStateStore {
    constructor(storage) {
        this.storage = storage;
        this.kind = 'localStorage';
    }

    get(hash, slot) {
        try {
            const json = this.storage.getItem(localSlotKey(hash, slot));
            return Promise.resolve(json ? normalizeSlotRecord(JSON.parse(json), slot) : null);
        } catch (err) {
            return Promise.reject(err);
        }
    }

    put(record) {
        try {
            this.storage.setItem(localSlotKey(record.romHash, record.slot), JSON.stringify(record));
            return Promise.resolve();
        } catch (err) {
            return Promise.reject(err);
        }
    }

    remove(hash, slot) {
        try {
            this.storage.removeItem(localSlotKey(hash, slot));
            return Promise.resolve();
        } catch (err) {
            return Promise.reject(err);
        }
    }

    // [{slot, savedAt}] of the used slots (without loading the states into objects twice)
    list(hash) {
        const out = [];
        for (let slot = 1; slot <= SLOT_COUNT; slot++) {
            try {
                const json = this.storage.getItem(localSlotKey(hash, slot));
                if (!json) continue;
                const rec = normalizeSlotRecord(JSON.parse(json), slot);
                if (rec) out.push({ slot, savedAt: rec.savedAt });
            } catch (err) {
                // unreadable entry: shown as empty
            }
        }
        return Promise.resolve(out);
    }

    migrate() {
        return Promise.resolve(false);   // slot 1 is the old key itself
    }
}

class IdbStateStore {
    constructor(db, storage) {
        this.db = db;
        this.storage = storage;          // localStorage, for the migration of old saves
        this.kind = 'indexedDB';
    }

    // Opens (or creates) the database; resolves to null if IndexedDB is unusable (then use localStorage)
    static open(idb, storage, timeoutMs = 3000) {
        return new Promise((resolve) => {
            let done = false;
            const finish = (value) => {
                if (done) return;
                done = true;
                resolve(value);
            };
            let req;
            try {
                req = idb.open('nes-emulator', 1);
            } catch (err) {
                finish(null);
                return;
            }
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('states')) db.createObjectStore('states');
            };
            req.onsuccess = () => {
                if (done) { try { req.result.close(); } catch (err) { /* ignore */ } return; }
                finish(new IdbStateStore(req.result, storage));
            };
            req.onerror = () => finish(null);
            req.onblocked = () => finish(null);
            setTimeout(() => finish(null), timeoutMs);
        });
    }

    request(mode, fn) {
        return new Promise((resolve, reject) => {
            let tx;
            try {
                tx = this.db.transaction('states', mode);
            } catch (err) {
                reject(err);
                return;
            }
            const req = fn(tx.objectStore('states'));
            let result;
            req.onsuccess = () => { result = req.result; };
            tx.oncomplete = () => resolve(result);
            tx.onerror = () => reject(tx.error || req.error);
            tx.onabort = () => reject(tx.error || req.error || new Error('transaction aborted'));
        });
    }

    get(hash, slot) {
        return this.request('readonly', (s) => s.get(hash + ':' + slot))
            .then((data) => (data ? normalizeSlotRecord(data, slot) : null));
    }

    put(record) {
        return this.request('readwrite', (s) => s.put(record, record.romHash + ':' + record.slot));
    }

    remove(hash, slot) {
        return this.request('readwrite', (s) => s.delete(hash + ':' + slot));
    }

    list(hash) {
        const jobs = [];
        for (let slot = 1; slot <= SLOT_COUNT; slot++) {
            jobs.push(this.get(hash, slot).then((rec) => (rec ? { slot, savedAt: rec.savedAt } : null), () => null));
        }
        return Promise.all(jobs).then((all) => all.filter(Boolean));
    }

    // Moves the old single localStorage save of this game into slot 1 (only if slot 1 is empty)
    migrate(hash) {
        let json;
        try {
            json = this.storage && this.storage.getItem(legacyStateKey(hash));
        } catch (err) {
            return Promise.resolve(false);
        }
        if (!json) return Promise.resolve(false);
        let rec;
        try {
            rec = normalizeSlotRecord(JSON.parse(json), 1);
        } catch (err) {
            rec = null;
        }
        if (!rec) return Promise.resolve(false);
        rec.romHash = rec.romHash || hash;
        return this.get(hash, 1).then((existing) => {
            if (existing) return false;
            return this.put(rec).then(() => {
                try { this.storage.removeItem(legacyStateKey(hash)); } catch (err) { /* keep it */ }
                return true;
            });
        });
    }
}

// Picks IndexedDB when it opens, else localStorage
function openStateStore(idb, storage) {
    if (!idb) return Promise.resolve(new LocalStateStore(storage));
    return IdbStateStore.open(idb, storage).then((store) => store || new LocalStateStore(storage));
}

// ---- files ----
function stateFileData(record) {
    return JSON.stringify({ format: STATE_FILE_FORMAT, v: 1, romHash: record.romHash, romName: record.romName,
        savedAt: record.savedAt, state: record.state });
}

// Parses an exported state file. Returns {record} or {error} (German message)
function parseStateFile(text, romHash, romName) {
    let data;
    try {
        data = JSON.parse(text);
    } catch (err) {
        return { error: 'Keine Spielstand-Datei (kein gültiges JSON).' };
    }
    let rec = null;
    if (data && data.format === STATE_FILE_FORMAT && data.state && typeof data.state === 'object') {
        rec = { v: 1, romHash: data.romHash, romName: data.romName || '', slot: 0, savedAt: data.savedAt || null, state: data.state };
    } else {
        rec = normalizeSlotRecord(data, 0);
    }
    if (!rec || !rec.state.cpu || !rec.state.ppu) return { error: 'Keine Spielstand-Datei dieses Emulators.' };
    if (!romHash) return { error: 'Bitte zuerst das passende Spiel laden, dann den Spielstand importieren.' };
    if (rec.romHash !== romHash) {
        const from = rec.romName ? ' (' + rec.romName + ')' : '';
        return { error: 'Der Spielstand gehört zu einem anderen Spiel' + from + ' und passt nicht zu ' + romName + '.' };
    }
    return { record: rec };
}

// "11.12.2026 14:03"
function formatSavedAt(ms) {
    if (!ms) return 'ALTER STAND';
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function baseName(name) {
    return (name || 'spiel').replace(/\.[^.]+$/, '');
}
