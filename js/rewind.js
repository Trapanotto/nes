// ============================================================================
// Rewind: in-memory ring of emulator snapshots (front end, no DOM).
//
// Snapshots come from nes.saveSnapshot() (the normal savestate object, but
// with typed-array copies instead of plain arrays). packSnapshot() turns such
// an object into one byte blob: the contents of every typed array followed by
// a small JSON "skeleton" (all scalars, strings, plain arrays).
//
// RewindBuffer keeps the newest snapshot (the head) as a blob and every older
// one as a backward delta: the XOR of its blob against the blob of the next
// newer snapshot, run-length encoded (mostly zero runs, so a frame-to-frame
// delta is 1-3 KB). pop() returns the head and rebuilds the previous blob from
// the stored delta in place, so stepping backwards never walks a chain. The
// oldest entries are dropped once the configured number of snapshots or bytes
// is exceeded; nothing depends on the oldest entry, so dropping it is free.
//
// Measured (Node, 2 KB-3.5 KB per snapshot incl. delta, saveSnapshot 0.01-0.04 ms,
// pack + delta 0.04-0.09 ms): a snapshot every 2nd frame costs about 3-5 % of
// the emulation time and 30 s of rewind need about 2-3 MB.
// ============================================================================

const SNAPSHOT_ARRAY_TYPES = [Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
    Float32Array, Float64Array, Uint8ClampedArray];
const SNAPSHOT_TA_KEY = '$ta';

// state object -> Uint8Array: [typed-array contents][JSON skeleton, ASCII, padded with spaces][4-byte JSON
// offset]. The skeleton travels in the blob, so the XOR delta covers it too (consecutive skeletons differ
// in a few digits). The padding keeps the blob length stable while numbers grow, so almost every snapshot
// can be stored as a delta. Note: the state object is consumed (its typed arrays are replaced by markers);
// pass a fresh nes.saveSnapshot() result.
const SNAPSHOT_JSON_PAD = 256;

function packSnapshot(state) {
    const arrays = [];
    const meta = [];
    let total = 0;
    const walk = (v) => {
        if (Array.isArray(v)) {
            for (let i = 0; i < v.length; i++) {
                const x = v[i];
                if (x !== null && typeof x === 'object') v[i] = visit(x);
            }
        } else {
            for (const k in v) {
                const x = v[k];
                if (x !== null && typeof x === 'object') v[k] = visit(x);
            }
        }
        return v;
    };
    const visit = (v) => {
        if (ArrayBuffer.isView(v)) {
            const type = SNAPSHOT_ARRAY_TYPES.indexOf(v.constructor);
            if (type < 0) return Array.from(v);
            arrays.push(v);
            meta.push(type, v.length);
            total += v.byteLength;
            return { [SNAPSHOT_TA_KEY]: arrays.length - 1 };
        }
        return walk(v);
    };
    const skeleton = visit(state);
    let json = JSON.stringify({ s: skeleton, a: meta });
    if (/[^\x00-\x7f]/.test(json)) json = json.replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    const dataLen = (total + 3) & ~3;
    const jsonLen = Math.ceil((json.length + 1) / SNAPSHOT_JSON_PAD) * SNAPSHOT_JSON_PAD;
    const bytes = new Uint8Array(dataLen + jsonLen + 4);
    let off = 0;
    for (const a of arrays) {
        bytes.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), off);
        off += a.byteLength;
    }
    off = dataLen;
    for (let i = 0; i < json.length; i++) bytes[off++] = json.charCodeAt(i);
    bytes.fill(0x20, off, dataLen + jsonLen);
    const end = dataLen + jsonLen;
    bytes[end] = dataLen & 0xFF; bytes[end + 1] = (dataLen >> 8) & 0xFF;
    bytes[end + 2] = (dataLen >> 16) & 0xFF; bytes[end + 3] = (dataLen >>> 24) & 0xFF;
    return bytes;
}

// blob -> state object with fresh typed arrays (loadState may keep references)
function unpackSnapshot(bytes) {
    const end = bytes.length - 4;
    const dataLen = (bytes[end] | (bytes[end + 1] << 8) | (bytes[end + 2] << 16) | (bytes[end + 3] << 24)) >>> 0;
    let json = '';
    const CHUNK = 8192;
    for (let i = dataLen; i < end; i += CHUNK) {
        json += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(end, i + CHUNK)));
    }
    const parsed = JSON.parse(json);
    const meta = parsed.a;
    const arrays = [];
    let off = 0;
    for (let i = 0; i < meta.length; i += 2) {
        const Type = SNAPSHOT_ARRAY_TYPES[meta[i]];
        const len = meta[i + 1];
        const n = len * Type.BYTES_PER_ELEMENT;
        arrays.push(new Type(bytes.buffer.slice(bytes.byteOffset + off, bytes.byteOffset + off + n)));
        off += n;
    }
    const walk = (v) => {
        if (v === null || typeof v !== 'object') return v;
        if (Array.isArray(v)) {
            for (let i = 0; i < v.length; i++) v[i] = walk(v[i]);
            return v;
        }
        const ta = v[SNAPSHOT_TA_KEY];
        if (typeof ta === 'number' && Object.keys(v).length === 1) return arrays[ta];
        for (const k in v) v[k] = walk(v[k]);
        return v;
    };
    return walk(parsed.s);
}

// ---- XOR + run-length delta ----
// Format: repeated [zero run (varint)] [literal count (varint)] [literal bytes = a ^ b]
let rewindScratch = new Uint8Array(65536);

// a and b: same length; when both start at offset 0 of their buffer and the length is a multiple of 4
// (packSnapshot output), equal stretches are skipped 4 bytes at a time
function deltaEncode(a, b) {
    const n = a.length;
    if (rewindScratch.length < n + (n >> 2) + 16) rewindScratch = new Uint8Array(n + (n >> 2) + 16);
    const out = rewindScratch;
    const words = (n & 3) === 0 && a.byteOffset === 0 && b.byteOffset === 0;
    const a32 = words ? new Uint32Array(a.buffer, 0, n >> 2) : null;
    const b32 = words ? new Uint32Array(b.buffer, 0, n >> 2) : null;
    let o = 0, i = 0;
    const varint = (v) => {
        while (v >= 0x80) { out[o++] = (v & 0x7F) | 0x80; v >>>= 7; }
        out[o++] = v;
    };
    while (i < n) {
        let z = i;
        if (words) {
            while (z < n && (z & 3) !== 0 && a[z] === b[z]) z++;
            if ((z & 3) === 0) {
                let w = z >> 2;
                const nw = n >> 2;
                while (w < nw && a32[w] === b32[w]) w++;
                z = w << 2;
            }
        }
        while (z < n && a[z] === b[z]) z++;
        const zeros = z - i;
        if (z >= n) {
            if (zeros > 0) { varint(zeros); varint(0); }
            break;
        }
        // literal run: stop at the first run of 3+ equal bytes (cheaper as a zero run)
        let e = z + 1;
        while (e < n) {
            if (a[e] !== b[e]) { e++; continue; }
            if (e + 2 < n && a[e + 1] === b[e + 1] && a[e + 2] === b[e + 2]) break;
            if (e + 2 >= n) break;
            e++;
        }
        varint(zeros);
        varint(e - z);
        if (o + (e - z) + 10 > out.length) {          // cannot happen with the size above, but stay safe
            const bigger = new Uint8Array(out.length * 2);
            bigger.set(out.subarray(0, o));
            rewindScratch = bigger;
            return deltaEncode(a, b);
        }
        for (let k = z; k < e; k++) out[o++] = a[k] ^ b[k];
        i = e;
    }
    return out.slice(0, o);
}

// target ^= delta (in place); turns the newer blob into the older one
function deltaApply(target, delta) {
    let p = 0, o = 0;
    const n = delta.length;
    const varint = () => {
        let v = 0, shift = 0, c;
        do { c = delta[p++]; v |= (c & 0x7F) << shift; shift += 7; } while (c & 0x80);
        return v >>> 0;
    };
    while (p < n) {
        o += varint();
        const lit = varint();
        for (let k = 0; k < lit; k++) target[o++] ^= delta[p++];
    }
    return target;
}

// ---- ring buffer ----
class RewindBuffer {
    // maxEntries: snapshots kept (seconds * fps / interval); maxBytes: memory bound of everything stored
    constructor(maxEntries, maxBytes) {
        this.maxEntries = Math.max(2, maxEntries | 0);
        this.maxBytes = maxBytes;
        this.ring = new Array(this.maxEntries);   // older snapshots as deltas, oldest at `start`
        this.start = 0;
        this.length = 0;                            // entries in the ring (the head is extra)
        this.head = null;                           // newest snapshot (packed blob)
        this.bytes = 0;                             // memory held (approximate, see entrySize)
        this.pushes = 0;
    }

    get count() { return this.length + (this.head ? 1 : 0); }

    clear() {
        this.ring = new Array(this.maxEntries);
        this.start = 0;
        this.length = 0;
        this.head = null;
        this.bytes = 0;
    }

    // Stored bytes plus a rough per-object overhead
    static entrySize(e) {
        return (e.delta ? e.delta.byteLength : e.byteLength) + 48;
    }

    // `state`: a fresh nes.saveSnapshot() result (consumed)
    push(state) {
        this.pushPacked(packSnapshot(state));
    }

    pushPacked(packed) {
        const head = this.head;
        if (head) {
            // the old head becomes a delta against the new head (kept whole if the blob size changed)
            const entry = head.length === packed.length ? { delta: deltaEncode(head, packed) } : head;
            this.bytes -= RewindBuffer.entrySize(head);
            if (this.length === this.maxEntries) this.dropOldest();
            this.ring[(this.start + this.length) % this.maxEntries] = entry;
            this.length++;
            this.bytes += RewindBuffer.entrySize(entry);
        }
        this.head = packed;
        this.bytes += RewindBuffer.entrySize(packed);
        this.pushes++;
        while (this.bytes > this.maxBytes && this.length > 0) this.dropOldest();
    }

    dropOldest() {
        const e = this.ring[this.start];
        this.ring[this.start] = undefined;
        this.start = (this.start + 1) % this.maxEntries;
        this.length--;
        this.bytes -= RewindBuffer.entrySize(e);
    }

    // Newest snapshot as a state object, without removing it (null when empty)
    peek() {
        return this.head ? unpackSnapshot(this.head) : null;
    }

    // Removes and returns the newest snapshot; the one before it becomes the head
    pop() {
        const head = this.head;
        if (!head) return null;
        const state = unpackSnapshot(head);
        this.bytes -= RewindBuffer.entrySize(head);
        if (this.length > 0) {
            const idx = (this.start + this.length - 1) % this.maxEntries;
            const e = this.ring[idx];
            this.ring[idx] = undefined;
            this.length--;
            this.bytes -= RewindBuffer.entrySize(e);
            // the blob of `state` is no longer needed: turn it into the previous one in place
            this.head = e.delta ? deltaApply(head, e.delta) : e;
            this.bytes += RewindBuffer.entrySize(this.head);
        } else {
            this.head = null;
        }
        return state;
    }
}
