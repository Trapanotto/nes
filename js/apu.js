// ============================================================================
// NES APU (2A03 audio unit)
//
// Pipeline:
//   channels (clocked per CPU cycle) -> non-linear mixer (lookup tables)
//   -> band-limited step synthesis (blip-style, see "Resampler") at the output sample rate
//   -> NES analog filter chain (HP 90 Hz, HP 442 Hz, LP 14 kHz)
//   -> ring buffer `audioBuffer` -> sink (AudioWorklet, or ScriptProcessor fallback)
//
// Headless (no AudioContext): nothing is ever sent anywhere; `audioBuffer` is a plain ring that drops the
// oldest samples when full, so it is bounded and deterministic (hashed by tools/headless.js together with
// bufferWritePos/bufferReadPos).
// ============================================================================

const APU_IRQ_FRAME = (typeof IRQ_FRAME !== 'undefined') ? IRQ_FRAME : 1;
const APU_IRQ_DMC = (typeof IRQ_DMC !== 'undefined') ? IRQ_DMC : 2;

// Length counter lookup table (from 2A03 documentation)
const LENGTH_TABLE = new Uint8Array([
    10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14,
    12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30
]);

// Duty cycle waveforms, 4 duties x 8 steps, flat (index = duty << 3 | step)
const DUTY_TABLE = new Uint8Array([
    0, 1, 0, 0, 0, 0, 0, 0,  // 12.5%
    0, 1, 1, 0, 0, 0, 0, 0,  // 25%
    0, 1, 1, 1, 1, 0, 0, 0,  // 50%
    1, 0, 0, 1, 1, 1, 1, 1   // 25% negated
]);

// Triangle channel 32-step sequence
const TRIANGLE_TABLE = new Uint8Array([
    15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0,
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15
]);

// Noise channel period lookup (in CPU cycles), NTSC and PAL
const NOISE_TABLE = new Uint16Array([4, 8, 16, 32, 64, 96, 128, 160, 202, 254, 380, 508, 762, 1016, 2034, 4068]);
const NOISE_TABLE_PAL = new Uint16Array([4, 8, 14, 30, 60, 88, 118, 148, 188, 236, 354, 472, 708, 944, 1890, 3778]);

// DMC rate table (in CPU cycles per output bit), NTSC and PAL
const DMC_TABLE = new Uint16Array([428, 380, 340, 320, 286, 254, 226, 214, 190, 160, 142, 128, 106, 84, 72, 54]);
const DMC_TABLE_PAL = new Uint16Array([398, 354, 316, 298, 276, 236, 210, 198, 176, 148, 132, 118, 98, 78, 66, 50]);

// Frame sequencer: cycles from one event to the next (CPU cycles), see nesdev "APU Frame Counter".
// NTSC:
//  4-step: quarter @7457, quarter+half @14913, quarter @22371, IRQ @29828, quarter+half+IRQ @29829, IRQ+wrap @29830
//  5-step: quarter @7457, q+h @14913, q @22371, q+h @37281, wrap @37282
// PAL (blargg pal_apu_tests readme: steps 8315/8314/8312/8314 after the $4017 write, vs. 7459/7456/7458/7458):
//  4-step: q @8313, q+h @16627, q @24939, IRQ @33252, q+h+IRQ @33253, IRQ+wrap @33254
//  5-step: q @8313, q+h @16627, q @24939, q+h @41565, wrap @41566
const FRAME_DELTAS = [
    new Int32Array([7457, 7456, 7458, 7457, 1, 1]),
    new Int32Array([7457, 7456, 7458, 14910, 1])
];
const FRAME_DELTAS_PAL = [
    new Int32Array([8313, 8314, 8312, 8313, 1, 1]),
    new Int32Array([8313, 8314, 8312, 16626, 1])
];
const APU_CPU_CLOCK_NTSC = 1789773;
const APU_CPU_CLOCK_PAL = 1662607;

// DMC DMA request timing (CPU cycles, see DMCChannel.schedule): reload DMA requested this many cycles
// after the step that empties the sample buffer; load DMA ($4015 enable) after the write cycle k.
const DMC_RELOAD_DMA_DELAY = 1;
const DMC_LOAD_DMA_DELAY_EVEN = 3;
const DMC_LOAD_DMA_DELAY_ODD = 4;

// ============================================================================
// Length counter write/clock race (blargg_apu_2005 10.len_halt_timing / 11.len_reload_timing).
// A register write lands after the APU step of its own cycle; if the very next step clocks the length
// counters, the hardware still sees the OLD halt flag for that clock, and a length reload is dropped when
// that clock decrements the counter (it works normally when the counter is 0 or does not change).
// The channels keep `lenHaltOld` (-1 none, 0/1 old halt) and `lenReload` (0 none) for that one step.
// ============================================================================
// A down-counter that reloads `period` on the clock that finds it at 0
// (pulse, triangle): its value after k clocks, and the number of reloads.
function apuTimerAfter(value, period, k) {
    return k <= value ? value - k : period - (k - value - 1) % (period + 1);
}
function apuReloads(value, period, k) {
    return k <= value ? 0 : 1 + (((k - value - 1) / (period + 1)) | 0);
}

function apuLenLoad(ch, val) {
    if (!ch.enabled) return;
    const v = LENGTH_TABLE[(val >> 3) & 0x1F];
    if (ch.apu.halfClockNext()) ch.lenReload = v;
    else ch.lengthCounter = v;
}

function apuLenHaltWrite(ch, oldHalt, newHalt) {
    if (oldHalt !== newHalt && ch.apu.halfClockNext()) ch.lenHaltOld = oldHalt ? 1 : 0;
}

// Half-frame length clock; returns true if lengthCounter changed.
function apuLenClock(ch, haltNow) {
    let halt = haltNow;
    if (ch.lenHaltOld >= 0) { halt = ch.lenHaltOld === 1; ch.lenHaltOld = -1; }
    const before = ch.lengthCounter;
    if (!halt && before > 0) ch.lengthCounter = before - 1;
    if (ch.lenReload !== 0) {
        if (ch.lengthCounter === before) ch.lengthCounter = ch.lenReload;
        ch.lenReload = 0;
    }
    return ch.lengthCounter !== before;
}

// Register index of a saved noise / DMC period (states written before the index was stored: look it up).
function apuPeriodIndex(idx, period, ntsc, pal) {
    if (idx !== undefined) return idx & 15;
    let i = ntsc.indexOf(period);
    if (i < 0) i = pal.indexOf(period);
    return i < 0 ? 0 : i;
}

function apuLenLoadState(ch, state) {
    ch.lenHaltOld = state.lenHaltOld !== undefined ? state.lenHaltOld : -1;
    ch.lenReload = state.lenReload | 0;
}

// Non-linear mixer lookup tables (nesdev "APU Mixer")
const PULSE_MIX = new Float64Array(31);
const TND_MIX = new Float64Array(203);
for (let i = 1; i < 31; i++) PULSE_MIX[i] = 95.52 / (8128 / i + 100);
for (let i = 1; i < 203; i++) TND_MIX[i] = 163.67 / (24329 / i + 100);

// ============================================================================
// Resampler kernel: band-limited impulse (windowed sinc), 32 taps, 128 sub-sample phases.
// A change of the mixer output by `d` at CPU-cycle time t is added as d * impulse(phase) into a small
// accumulation ring; the output sample is the running sum of that ring (= sum of band-limited steps).
// Each phase is normalised to sum 1 so the DC level is exact. Cutoff 0.45 * fs (Blackman window) keeps
// the transition band below Nyquist so frequencies that would alias are strongly attenuated.
// Why not box-filter averaging: a box filter only gives sinc(f) roll-off (~13 dB first sidelobe) so
// harmonics above Nyquist still fold back audibly; band-limited steps cost 32 MACs only when the mixer
// output actually changes, which is far cheaper than per-cycle filtering.
// ============================================================================
const BLIP_TAPS = 32;
const BLIP_PHASES = 128;
const BLIP_KERNEL = (function () {
    const k = new Float64Array(BLIP_TAPS * (BLIP_PHASES + 1));
    const fc = 0.45;
    for (let p = 0; p <= BLIP_PHASES; p++) {      // one row more for addDeltaFine
        const frac = p / BLIP_PHASES;
        let sum = 0;
        for (let i = 0; i < BLIP_TAPS; i++) {
            const x = i - (BLIP_TAPS / 2 - 0.5) - frac;       // distance from impulse centre, in samples
            const a = 2 * Math.PI * fc * x;
            const sinc = Math.abs(a) < 1e-9 ? 1 : Math.sin(a) / a;
            const w = (x + BLIP_TAPS / 2) / BLIP_TAPS;        // 0..1 across the kernel
            const win = 0.42 - 0.5 * Math.cos(2 * Math.PI * w) + 0.08 * Math.cos(4 * Math.PI * w);
            const v = sinc * win;
            k[p * BLIP_TAPS + i] = v;
            sum += v;
        }
        for (let i = 0; i < BLIP_TAPS; i++) k[p * BLIP_TAPS + i] /= sum;
    }
    return k;
})();

// ============================================================================
// Ring player: jitter buffer used by the AudioWorklet and by the ScriptProcessor fallback.
// Self-contained (no outer references) because its source text is also injected into the worklet.
//  - starts playing only when `startLevel` samples are queued (also after an underrun)
//  - underrun: holds the last sample and fades to silence over ~128 samples (no click), then re-buffers
//  - overrun: when more than `highWater` samples would be queued, the OLDEST samples are dropped so that
//    `dropTo` remain (e.g. tab was in background and emulation caught up in a burst)
// ============================================================================
class NesRingPlayer {
    constructor(capacity, startLevel, highWater, dropTo) {
        this.ring = new Float32Array(capacity);
        this.mask = capacity - 1;
        this.rp = 0;
        this.count = 0;
        this.startLevel = startLevel;
        this.highWater = highWater;
        this.dropTo = dropTo;
        this.playing = false;
        this.held = 0;
        this.g = 0;
        this.underruns = 0;
        this.overruns = 0;
    }

    push(data) {
        let n = data.length, o = 0;
        if (n > this.highWater) { o = n - this.highWater; n = this.highWater; }
        if (this.count + n > this.highWater) {
            const drop = this.count + n - this.dropTo;
            if (drop >= this.count) { this.rp = (this.rp + this.count) & this.mask; this.count = 0; }
            else { this.rp = (this.rp + drop) & this.mask; this.count -= drop; }
            this.overruns++;
        }
        let wp = (this.rp + this.count) & this.mask;
        for (let i = 0; i < n; i++) { this.ring[wp] = data[o + i]; wp = (wp + 1) & this.mask; }
        this.count += n;
    }

    pull(out, n) {
        const step = 1 / 128;
        for (let i = 0; i < n; i++) {
            if (this.playing && this.count === 0) { this.playing = false; this.underruns++; }
            if (!this.playing && this.count >= this.startLevel) this.playing = true;
            let s;
            if (this.playing) {
                s = this.ring[this.rp];
                this.rp = (this.rp + 1) & this.mask;
                this.count--;
                this.held = s;
                if (this.g < 1) this.g = Math.min(1, this.g + step);
            } else {
                s = this.held;
                if (this.g > 0) this.g = Math.max(0, this.g - step);
            }
            out[i] = s * this.g;
        }
    }
}

// Body of the AudioWorklet module (stringified; runs in AudioWorkletGlobalScope next to NesRingPlayer).
function nesApuWorkletMain() {
    class NesApuProcessor extends AudioWorkletProcessor {
        constructor(options) {
            super();
            const o = options.processorOptions;
            this.player = new NesRingPlayer(o.capacity, o.startLevel, o.highWater, o.dropTo);
            this.ticks = 0;
            this.port.onmessage = (e) => {
                const d = e.data;
                if (d && d.samples) this.player.push(d.samples);
            };
        }
        process(inputs, outputs) {
            const out = outputs[0];
            const ch0 = out[0];
            this.player.pull(ch0, ch0.length);
            for (let c = 1; c < out.length; c++) out[c].set(ch0);
            if ((++this.ticks & 3) === 0) {
                this.port.postMessage({ fill: this.player.count, under: this.player.underruns, over: this.player.overruns });
            }
            return true;
        }
    }
    registerProcessor('nes-apu', NesApuProcessor);
}

class NesWorkletSink {
    constructor(node) {
        this.node = node;
        this.reported = 0;
        this.sent = 0;
        this.underruns = 0;
        this.overruns = 0;
        node.port.onmessage = (e) => {
            const d = e.data;
            this.reported = d.fill; this.sent = 0;
            this.underruns = d.under; this.overruns = d.over;
        };
    }
    get fill() { return this.reported + this.sent; }
    push(arr) {
        this.sent += arr.length;
        this.node.port.postMessage({ samples: arr }, [arr.buffer]);
    }
}

class NesScriptSink {
    constructor(player) { this.player = player; }
    get fill() { return this.player.count; }
    get underruns() { return this.player.underruns; }
    get overruns() { return this.player.overruns; }
    push(arr) { this.player.push(arr); }
}

// ============================================================================
// Shared audio output: ONE AudioContext + node for the page lifetime, no matter how many NES/APU
// instances or resets happen. APUs attach to it as the (single) producer.
// ============================================================================
class NesAudioOutput {
    constructor(AC) {
        this.ctx = new AC({ latencyHint: 'interactive' });
        this.gain = this.ctx.createGain();
        this.gain.connect(this.ctx.destination);
        this.sink = null;
        this.kind = 'none';
        this.owner = null;
        this.node = null;
        const sr = this.ctx.sampleRate;
        let cap = 1; while (cap < sr * 0.5) cap <<= 1;
        this.params = {
            capacity: cap,
            startLevel: Math.round(sr * NesAudioOutput.TARGET_LATENCY),
            highWater: Math.round(sr * 0.25),
            dropTo: Math.round(sr * NesAudioOutput.TARGET_LATENCY)
        };
        NesAudioOutput.applyGain(this);
        this.ready = this._initNode().catch((e) => { console.warn('Audio init failed:', e); });
    }

    static create() {
        const g = (typeof window !== 'undefined') ? window : globalThis;
        const AC = g.AudioContext || g.webkitAudioContext;
        return AC ? new NesAudioOutput(AC) : null;
    }

    static applyGain(out) {
        out = out || NesAudioOutput.shared;
        if (!out || !out.gain) return;
        const v = NesAudioOutput.muted ? 0 : NesAudioOutput.volume;
        try { out.gain.gain.setTargetAtTime(v, out.ctx.currentTime, 0.015); } catch (e) { out.gain.gain.value = v; }
    }

    _initNode() {
        const ctx = this.ctx;
        const g = (typeof window !== 'undefined') ? window : globalThis;
        if (ctx.audioWorklet && typeof g.AudioWorkletNode !== 'undefined' && typeof Blob !== 'undefined' &&
            typeof URL !== 'undefined' && URL.createObjectURL) {
            // file:// pages cannot addModule() a relative script in Chrome, so build the module from a Blob.
            let url;
            try {
                const src = NesRingPlayer.toString() + '\n;(' + nesApuWorkletMain.toString() + ')();';
                url = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
                return ctx.audioWorklet.addModule(url).then(() => {
                    URL.revokeObjectURL(url);
                    this.node = new g.AudioWorkletNode(ctx, 'nes-apu', {
                        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1],
                        processorOptions: this.params
                    });
                    this.node.connect(this.gain);
                    this.sink = new NesWorkletSink(this.node);
                    this.kind = 'worklet';
                }).catch((e) => {
                    try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ }
                    console.warn('AudioWorklet unavailable, falling back to ScriptProcessor:', e);
                    this._initScript();
                });
            } catch (e) {
                console.warn('AudioWorklet setup failed, falling back to ScriptProcessor:', e);
            }
        }
        this._initScript();
        return Promise.resolve();
    }

    _initScript() {
        const ctx = this.ctx;
        if (!ctx.createScriptProcessor) return;
        const p = this.params;
        const player = new NesRingPlayer(p.capacity, p.startLevel, p.highWater, p.dropTo);
        const node = ctx.createScriptProcessor(1024, 0, 1);
        node.onaudioprocess = (e) => {
            const out = e.outputBuffer.getChannelData(0);
            player.pull(out, out.length);
        };
        node.connect(this.gain);
        this.node = node;
        this.sink = new NesScriptSink(player);
        this.kind = 'scriptprocessor';
    }
}
NesAudioOutput.shared = null;
NesAudioOutput.volume = 1;
NesAudioOutput.muted = false;
NesAudioOutput.TARGET_LATENCY = 0.06;   // seconds of audio kept queued in the sink

// ============================================================================
// APU
// ============================================================================
class APU {
    constructor(nes) {
        this.nes = nes;

        // Output ring (allocated once, never re-created on reset). Names kept for tools/headless.js.
        this.bufferSize = 16384;
        this.bufferMask = this.bufferSize - 1;
        this.audioBuffer = new Float32Array(this.bufferSize);
        this.bufferWritePos = 0;
        this.bufferReadPos = 0;

        // Resampler accumulation ring (band-limited step deltas)
        this.blipRing = new Float64Array(64);

        // Audio sink state (survives reset())
        this.sink = null;
        this.outputHeld = false;         // see holdOutput()
        this.heldSink = null;
        this._audioInit = false;
        this.flushThreshold = 256;       // samples per chunk handed to the sink
        this.rateAdj = 0;                // dynamic rate control, fraction (|x| <= 0.005)

        // Output rate
        this.cpuClockRate = APU_CPU_CLOCK_NTSC;   // set by setRegion()
        this.sampleRate = 44100;

        // Region-dependent tables (setRegion() switches them)
        this.region = 'ntsc';
        this.frameDeltas = FRAME_DELTAS;
        this.noiseTable = NOISE_TABLE;
        this.dmcTable = DMC_TABLE;

        // Channels (allocated once; reset() re-initialises them in place)
        this.mixDirty = true;
        this.expAudio = null;            // mapper with expansion audio (set by NES.loadROM), see mappers.js
        this.expLast = 0;
        this.pulse1 = new PulseChannel(1, this);   // ones' complement sweep
        this.pulse2 = new PulseChannel(2, this);   // twos' complement sweep
        this.triangle = new TriangleChannel(this);
        this.noise = new NoiseChannel(this);
        this.dmc = new DMCChannel(this);

        // Channel mute flags for debugging (bit masks applied in the mixer)
        this.mutePulse1 = false;
        this.mutePulse2 = false;
        this.muteTriangle = false;
        this.muteNoise = false;
        this.muteDMC = false;
        this._muteMask = [0xFF, 0xFF, 0xFF, 0xFF, 0xFF];

        this.setSampleRate(this.sampleRate);
        this.reset();
    }

    get audioContext() { return NesAudioOutput.shared ? NesAudioOutput.shared.ctx : null; }
    get volume() { return NesAudioOutput.volume; }
    get muted() { return NesAudioOutput.muted; }

    // ---- region -------------------------------------------------------------------------------------
    // 'ntsc' | 'pal': frame-sequencer step lengths, noise / DMC period tables and the CPU clock used for
    // resampling. Keeps all other state (also called by nes.loadState() after apu.loadState()); the noise
    // and DMC periods are re-derived from their register indices.
    setRegion(region) {
        const pal = region === 'pal';
        this.region = pal ? 'pal' : 'ntsc';
        this.frameDeltas = pal ? FRAME_DELTAS_PAL : FRAME_DELTAS;
        this.noiseTable = pal ? NOISE_TABLE_PAL : NOISE_TABLE;
        this.dmcTable = pal ? DMC_TABLE_PAL : DMC_TABLE;
        this.noise.timerPeriod = this.noiseTable[this.noise.periodIdx];
        this.dmc.timerPeriod = this.dmcTable[this.dmc.rateIdx];
        this.cpuClockRate = pal ? APU_CPU_CLOCK_PAL : APU_CPU_CLOCK_NTSC;
        this.setSampleRate(this.sampleRate);
    }

    // ---- reset / state ------------------------------------------------------------------------------
    // soft === true: reset button. The 2A03 then acts as if $4015 = 0 and $4017 = (last value) were
    // written; channel registers (duty, envelope, sweep, timers, triangle control/halt) keep their
    // values, the triangle sequencer restarts at step 0 and the DMC output keeps only bit 0.
    reset(soft) {
        if (soft) {
            this.pulse1.setEnabled(false);
            this.pulse2.setEnabled(false);
            this.triangle.setEnabled(false);
            this.noise.setEnabled(false);
            this.dmc.setEnabled(false);
            this.dmc.irqFlag = false;
            this.frameIRQ = false;
            this.triangle.sequencePos = 0;
            this.triangle.recalc();
            this.dmc.outputLevel &= 1;
            this.frameMode = this.pendingMode;   // mode and IRQ inhibit are rewritten unchanged
            this.fcIdx = 0;
            this.fcCountdown = this.frameDeltas[this.frameMode][0];
            this.fcReset = 0;
            for (const ch of [this.pulse1, this.pulse2, this.triangle, this.noise]) {
                ch.lenHaltOld = -1; ch.lenReload = 0;
            }
            this.mixDirty = true;
            this._updateIRQ();
            this.resyncOutput();
            return;
        }
        // Frame counter
        this.frameMode = 0;          // 0 = 4-step, 1 = 5-step
        this.pendingMode = 0;
        this.irqInhibit = false;
        this.frameIRQ = false;
        this.fcIdx = 0;              // index of the next sequencer event
        this.fcCountdown = this.frameDeltas[0][0];
        this.fcReset = 0;            // cycles until a pending $4017 reset takes effect
        this.oddCycle = 0;           // CPU-cycle parity for APU-rate channels (never reset by $4017)

        this.pulse1.reset();
        this.pulse2.reset();
        this.triangle.reset();
        this.noise.reset();
        this.dmc.reset();

        this._setMuteFlags();
        this._updateIRQ();
        this.resyncOutput();
    }

    _setMuteFlags() {
        const m = this._muteMask;
        m[0] = this.mutePulse1 ? 0 : 0xFF;
        m[1] = this.mutePulse2 ? 0 : 0xFF;
        m[2] = this.muteTriangle ? 0 : 0xFF;
        m[3] = this.muteNoise ? 0 : 0xFF;
        m[4] = this.muteDMC ? 0 : 0xFF;
        this.mixDirty = true;
    }

    // Re-initialise the resampler / filters from the current channel state (after reset or loadState).
    // Starting the integrator at the current mixer level avoids a start-up thump.
    resyncOutput() {
        this.blipRing.fill(0);
        this.blipPos = 0;
        this.sampleTimer = 0;
        this.lastKey = this._mixKey();
        const level = PULSE_MIX[this.lastKey & 31] + TND_MIX[this.lastKey >> 5];
        const ex = this.expAudio;
        const exp = ex ? ex.audioOutput() : 0;      // expansion level is part of the start state
        // A time-multiplexed DAC stands in some slot right now: start from its average (audioMean) instead
        const mean = ex && ex.audioMean ? ex.audioMean() : exp;
        this.expLast = exp;
        this.lastLevel = level;
        this.blipSum = level + mean;
        if (exp !== mean) this.addDeltaFine(exp - mean);
        this.hp1x = level + mean; this.hp1y = 0;
        this.hp2x = 0; this.hp2y = 0;
        this.lpY = 0;
    }

    setSampleRate(sr) {
        this.sampleRate = sr;
        this.nominalCps = this.cpuClockRate / sr;     // CPU cycles per output sample
        this._applyRate();
        const dt = 1 / sr;
        const hp = (fc) => { const rc = 1 / (2 * Math.PI * fc); return rc / (rc + dt); };
        this.hp1a = hp(90);
        this.hp2a = hp(442);
        const rcl = 1 / (2 * Math.PI * 14000);
        this.lpA = dt / (rcl + dt);
    }

    _applyRate() {
        this.cps = this.nominalCps * (1 + this.rateAdj);
        this.invCps = 1 / this.cps;
    }

    saveState() {
        return {
            frameMode: this.frameMode, pendingMode: this.pendingMode,
            frameIRQ: this.frameIRQ, irqInhibit: this.irqInhibit,
            fcIdx: this.fcIdx, fcCountdown: this.fcCountdown, fcReset: this.fcReset, oddCycle: this.oddCycle,
            pulse1: this.pulse1.saveState(),
            pulse2: this.pulse2.saveState(),
            triangle: this.triangle.saveState(),
            noise: this.noise.saveState(),
            dmc: this.dmc.saveState(),
            mutePulse1: this.mutePulse1, mutePulse2: this.mutePulse2, muteTriangle: this.muteTriangle,
            muteNoise: this.muteNoise, muteDMC: this.muteDMC
        };
    }

    loadState(state) {
        this.frameMode = state.frameMode ? 1 : 0;
        this.pendingMode = state.pendingMode !== undefined ? state.pendingMode : this.frameMode;
        this.frameIRQ = !!state.frameIRQ;
        this.irqInhibit = !!state.irqInhibit;
        if (state.fcIdx !== undefined) {
            this.fcIdx = state.fcIdx; this.fcCountdown = state.fcCountdown; this.fcReset = state.fcReset | 0;
            this.oddCycle = state.oddCycle | 0;
        } else {   // state saved by the old APU: restart the sequencer
            this.fcIdx = 0; this.fcCountdown = this.frameDeltas[this.frameMode][0]; this.fcReset = 0;
            this.oddCycle = (state.cycleCount | 0) & 1;
        }
        this.pulse1.loadState(state.pulse1);
        this.pulse2.loadState(state.pulse2);
        this.triangle.loadState(state.triangle);
        this.noise.loadState(state.noise);
        this.dmc.loadState(state.dmc);
        this.mutePulse1 = !!state.mutePulse1; this.mutePulse2 = !!state.mutePulse2;
        this.muteTriangle = !!state.muteTriangle; this.muteNoise = !!state.muteNoise; this.muteDMC = !!state.muteDMC;
        this._setMuteFlags();
        this._updateIRQ();
        this.resyncOutput();
    }

    // ---- IRQ ----------------------------------------------------------------------------------------
    _updateIRQ() {
        const cpu = this.nes && this.nes.cpu;
        if (!cpu || !cpu.setIRQ) return;
        cpu.setIRQ(APU_IRQ_FRAME, this.frameIRQ);
        cpu.setIRQ(APU_IRQ_DMC, this.dmc.irqFlag);
    }

    setFrameIRQ(on) {
        if (this.frameIRQ === on) return;
        this.frameIRQ = on;
        const cpu = this.nes && this.nes.cpu;
        if (cpu && cpu.setIRQ) cpu.setIRQ(APU_IRQ_FRAME, on);
    }

    setDMCIRQ(on) {
        this.dmc.irqFlag = on;
        const cpu = this.nes && this.nes.cpu;
        if (cpu && cpu.setIRQ) cpu.setIRQ(APU_IRQ_DMC, on);
    }

    // DMC DMA read performed by the CPU (NES.dmcDmaDone); APU stepped for all cycles < cycle.
    dmcDmaDone(value, cycle) {
        this.dmc.dmaDone(value);
    }

    // ---- per-cycle ----------------------------------------------------------------------------------
    step() {
        const p1 = this.pulse1, p2 = this.pulse2, tri = this.triangle, noi = this.noise, dmc = this.dmc;

        tri.clockTimer();
        noi.clockTimer();
        dmc.clockTimer();
        this.oddCycle ^= 1;
        if (this.oddCycle) {       // pulse timers run at the APU rate (every other CPU cycle)
            p1.clockTimer();
            p2.clockTimer();
        }

        // Frame sequencer (countdown to next event; delayed reset after a $4017 write)
        if (this.fcReset > 0 && --this.fcReset === 0) this.frameReset();
        else if (--this.fcCountdown === 0) this.frameEvent();

        // Output: resampler clock first, then register the mixer change within the new sample interval
        if (++this.sampleTimer >= this.cps) {
            this.sampleTimer -= this.cps;
            this.emitSample();
        }
        if (this.mixDirty) {       // some channel output changed (they cache it in .out)
            this.mixDirty = false;
            const key = this._mixKey();
            if (key !== this.lastKey) {
                this.lastKey = key;
                const level = PULSE_MIX[key & 31] + TND_MIX[key >> 5];
                this.addDelta(level - this.lastLevel);
                this.lastLevel = level;
            }
        }
        if (this.expAudio !== null) {      // expansion audio: mapper level added as its own band-limited step
            const e = this.expAudio.audioOutput();
            if (e !== this.expLast) { this.addDeltaFine(e - this.expLast); this.expLast = e; }
        }
    }

    // n calls of step(). Stretches in which step() would do nothing but count
    // timers down, reload idle channels' timers and emit output samples are
    // done in one go: no frame-sequencer step or pending $4017 reset, no
    // mixer change pending, no expansion audio, and no timer reload of a
    // channel whose output could change (an idle channel - triangle with a
    // halted sequencer, pulse / noise silenced by length counter or sweep with
    // output 0 - only advances its duty position / shift register on a
    // reload, which is done here). Every other cycle runs step().
    stepMany(n) {
        const p1 = this.pulse1, p2 = this.pulse2, tri = this.triangle, noi = this.noise, dmc = this.dmc;
        while (n > 0) {
            if (!this.mixDirty && this.fcReset === 0 && this.expAudio === null) {
                let m = n;
                // triangle: reload on the step that finds 0; while its sequencer
                // is halted (length or linear counter 0) a reload changes nothing else
                const triIdle = tri.lengthCounter === 0 || tri.linearCounterValue === 0;
                if (!triIdle && tri.timerValue < m) m = tri.timerValue;
                // noise and DMC: reload when --timer <= 0
                const noiIdle = noi.lengthCounter === 0 && noi.out === 0 && noi.timerPeriod > 0;
                if (!noiIdle && noi.timerValue - 1 < m) m = noi.timerValue - 1;
                if (dmc.timerValue - 1 < m) m = dmc.timerValue - 1;
                if (this.fcCountdown - 1 < m) m = this.fcCountdown - 1;
                // pulse timers count on the steps that set oddCycle; the one
                // that finds 0 is step 2 * timer + oddCycle + 1
                const p1Idle = (p1.lengthCounter === 0 || p1.sweepMuting) && p1.out === 0;
                const p2Idle = (p2.lengthCounter === 0 || p2.sweepMuting) && p2.out === 0;
                if (!p1Idle && 2 * p1.timerValue + this.oddCycle < m) m = 2 * p1.timerValue + this.oddCycle;
                if (!p2Idle && 2 * p2.timerValue + this.oddCycle < m) m = 2 * p2.timerValue + this.oddCycle;
                if (m > 0) {
                    // the resampler clock, one by one as step() does
                    let st = this.sampleTimer, cps = this.cps;
                    for (let i = 0; i < m; i++) {
                        if (++st >= cps) {
                            st -= cps;
                            this.emitSample();
                            cps = this.cps;     // a flush may adjust the rate
                        }
                    }
                    this.sampleTimer = st;
                    tri.timerValue = apuTimerAfter(tri.timerValue, tri.timerPeriod, m);
                    if (noiIdle) {
                        // reload when --timer <= 0: first at step max(timer, 1), then every period
                        const e1 = noi.timerValue >= 1 ? noi.timerValue : 1, P = noi.timerPeriod;
                        if (m < e1) noi.timerValue -= m;
                        else {
                            let r = 1 + (((m - e1) / P) | 0);
                            noi.timerValue = P - (m - e1) % P;
                            let sr = noi.shiftRegister;
                            const tap = noi.mode ? 6 : 1;
                            for (; r > 0; r--) sr = (sr >> 1) | (((sr & 1) ^ ((sr >> tap) & 1)) << 14);
                            noi.shiftRegister = sr;
                        }
                    } else noi.timerValue -= m;
                    dmc.timerValue -= m;
                    this.fcCountdown -= m;
                    const pc = (m + (this.oddCycle ^ 1)) >> 1;
                    if (pc > 0) {
                        p1.dutyPos = (p1.dutyPos + apuReloads(p1.timerValue, p1.timerPeriod, pc)) & 7;
                        p1.timerValue = apuTimerAfter(p1.timerValue, p1.timerPeriod, pc);
                        p2.dutyPos = (p2.dutyPos + apuReloads(p2.timerValue, p2.timerPeriod, pc)) & 7;
                        p2.timerValue = apuTimerAfter(p2.timerValue, p2.timerPeriod, pc);
                    }
                    this.oddCycle ^= m & 1;
                    n -= m;
                    continue;
                }
            }
            this.step();
            n--;
        }
    }

    // Steps until (and including) the next frame-sequencer step, the only one
    // that can raise an IRQ by itself (the DMC IRQ comes with a DMA read).
    stepsToFrameEvent() {
        return this.fcReset > 0 && this.fcReset < this.fcCountdown ? this.fcReset : this.fcCountdown;
    }

    _mixKey() {
        const m = this._muteMask;
        return ((this.pulse1.out & m[0]) + (this.pulse2.out & m[1])) |
            (((this.triangle.out & m[2]) * 3 + (this.noise.out & m[3]) * 2 + (this.dmc.outputLevel & m[4])) << 5);
    }

    frameEvent() {
        const i = this.fcIdx;
        if (this.frameMode === 0) {
            switch (i) {
                case 0: case 2: this.clockQuarter(); break;
                case 1: this.clockQuarter(); this.clockHalf(); break;
                case 3: if (!this.irqInhibit) this.setFrameIRQ(true); break;
                case 4: this.clockQuarter(); this.clockHalf(); if (!this.irqInhibit) this.setFrameIRQ(true); break;
                case 5: if (!this.irqInhibit) this.setFrameIRQ(true); break;
            }
        } else {
            switch (i) {
                case 0: case 2: this.clockQuarter(); break;
                case 1: case 3: this.clockQuarter(); this.clockHalf(); break;
            }
        }
        const d = this.frameDeltas[this.frameMode];
        this.fcIdx = (i + 1 >= d.length) ? 0 : i + 1;
        this.fcCountdown = d[this.fcIdx];
    }

    // True if the next step() clocks the length counters (half-frame event or 5-step $4017 reset).
    halfClockNext() {
        if (this.fcReset === 1) return this.pendingMode === 1;
        if (this.fcCountdown !== 1) return false;
        const i = this.fcIdx;
        return this.frameMode === 0 ? (i === 1 || i === 4) : (i === 1 || i === 3);
    }

    // Takes effect 3-4 CPU cycles after the $4017 write
    frameReset() {
        this.frameMode = this.pendingMode;
        this.fcIdx = 0;
        this.fcCountdown = this.frameDeltas[this.frameMode][0];
        if (this.frameMode === 1) { this.clockQuarter(); this.clockHalf(); }
    }

    clockQuarter() {
        this.pulse1.clockEnvelope();
        this.pulse2.clockEnvelope();
        this.triangle.clockLinearCounter();
        this.noise.clockEnvelope();
    }

    clockHalf() {
        this.pulse1.clockLengthCounter();
        this.pulse1.clockSweep();
        this.pulse2.clockLengthCounter();
        this.pulse2.clockSweep();
        this.triangle.clockLengthCounter();
        this.noise.clockLengthCounter();
    }

    // ---- resampler ----------------------------------------------------------------------------------
    addDelta(d) {
        let phase = (this.sampleTimer * this.invCps * BLIP_PHASES) | 0;
        if (phase >= BLIP_PHASES) phase = BLIP_PHASES - 1;
        const kb = phase * BLIP_TAPS;
        const ring = this.blipRing;
        let pos = this.blipPos;
        for (let i = 0; i < BLIP_TAPS; i++) {
            ring[(pos + i) & 63] += d * BLIP_KERNEL[kb + i];
        }
    }

    // The same with the phase interpolated between two kernel rows. Expansion chips with a time-multiplexed DAC
    // (N163, VRC7) output pulses of a few CPU cycles; rounding their edges to 1/128 sample would be heard as noise.
    addDeltaFine(d) {
        const x = this.sampleTimer * this.invCps * BLIP_PHASES;
        let phase = x | 0;
        if (phase >= BLIP_PHASES) phase = BLIP_PHASES - 1;
        const kb = phase * BLIP_TAPS, kc = kb + BLIP_TAPS;
        const d1 = d * (x - phase), d0 = d - d1;
        const ring = this.blipRing;
        const pos = this.blipPos;
        for (let i = 0; i < BLIP_TAPS; i++) {
            ring[(pos + i) & 63] += d0 * BLIP_KERNEL[kb + i] + d1 * BLIP_KERNEL[kc + i];
        }
    }

    emitSample() {
        const ring = this.blipRing;
        const pos = this.blipPos;
        this.blipSum += ring[pos];
        ring[pos] = 0;
        this.blipPos = (pos + 1) & 63;
        const x = this.blipSum;

        // NES output filters: two first-order high-passes (90 Hz, 442 Hz) and a 14 kHz low-pass
        const y1 = this.hp1a * (this.hp1y + x - this.hp1x);
        this.hp1x = x; this.hp1y = y1;
        const y2 = this.hp2a * (this.hp2y + y1 - this.hp2x);
        this.hp2x = y1; this.hp2y = y2;
        this.lpY += this.lpA * (y2 - this.lpY);

        let s = this.lpY * APU.OUTPUT_GAIN;
        if (s > 1) s = 1; else if (s < -1) s = -1;

        const w = this.bufferWritePos;
        const next = (w + 1) & this.bufferMask;
        if (next === this.bufferReadPos) this.bufferReadPos = (this.bufferReadPos + 1) & this.bufferMask;  // drop oldest
        this.audioBuffer[w] = s;
        this.bufferWritePos = next;

        if (this.sink !== null && ((next - this.bufferReadPos) & this.bufferMask) >= this.flushThreshold) this.flush();
    }

    // Hand the queued samples to the sink and adjust the resampling ratio from its fill level.
    flush() {
        const sink = this.sink;
        const n = (this.bufferWritePos - this.bufferReadPos) & this.bufferMask;
        if (n === 0) return;
        const arr = new Float32Array(n);
        let r = this.bufferReadPos;
        for (let i = 0; i < n; i++) { arr[i] = this.audioBuffer[r]; r = (r + 1) & this.bufferMask; }
        this.bufferReadPos = r;
        sink.push(arr);

        // Dynamic rate control: +-0.5 % at +-(target) deviation, smoothed. Fill too high -> fewer samples.
        const target = this.sampleRate * NesAudioOutput.TARGET_LATENCY;
        let err = (sink.fill - target) / target;
        if (err > 1) err = 1; else if (err < -1) err = -1;
        this.rateAdj += (err * 0.005 - this.rateAdj) * 0.05;
        this._applyRate();
    }

    getBufferLevel() {
        return (this.bufferWritePos - this.bufferReadPos) & this.bufferMask;
    }

    // ---- registers ----------------------------------------------------------------------------------
    writeRegister(addr, val) {
        switch (addr) {
            case 0x4000: this.pulse1.writeControl(val); break;
            case 0x4001: this.pulse1.writeSweep(val); break;
            case 0x4002: this.pulse1.writeTimerLo(val); break;
            case 0x4003: this.pulse1.writeTimerHi(val); break;
            case 0x4004: this.pulse2.writeControl(val); break;
            case 0x4005: this.pulse2.writeSweep(val); break;
            case 0x4006: this.pulse2.writeTimerLo(val); break;
            case 0x4007: this.pulse2.writeTimerHi(val); break;
            case 0x4008: this.triangle.writeControl(val); break;
            case 0x400A: this.triangle.writeTimerLo(val); break;
            case 0x400B: this.triangle.writeTimerHi(val); break;
            case 0x400C: this.noise.writeControl(val); break;
            case 0x400E: this.noise.writePeriod(val); break;
            case 0x400F: this.noise.writeLength(val); break;
            case 0x4010: this.dmc.writeControl(val); break;
            case 0x4011: this.dmc.writeDirectLoad(val); break;
            case 0x4012: this.dmc.writeAddress(val); break;
            case 0x4013: this.dmc.writeLength(val); break;

            case 0x4015:
                this.pulse1.setEnabled(!!(val & 0x01));
                this.pulse2.setEnabled(!!(val & 0x02));
                this.triangle.setEnabled(!!(val & 0x04));
                this.noise.setEnabled(!!(val & 0x08));
                this.dmc.setEnabled(!!(val & 0x10));
                this.setDMCIRQ(false);   // any write to $4015 acknowledges the DMC interrupt
                break;

            case 0x4017:
                this.pendingMode = (val >> 7) & 1;
                this.irqInhibit = !!(val & 0x40);
                if (this.irqInhibit) this.setFrameIRQ(false);
                // Sequencer reset (and, in 5-step mode, an immediate quarter+half clock) happens 3 CPU
                // cycles later if the write lands on an APU cycle, 4 otherwise. The CPU-cycle parity
                // (oddCycle) is deliberately untouched.
                this.fcReset = this.oddCycle ? 3 : 4;
                break;
        }
    }

    readStatus() {
        let status = 0;
        if (this.pulse1.lengthCounter > 0) status |= 0x01;
        if (this.pulse2.lengthCounter > 0) status |= 0x02;
        if (this.triangle.lengthCounter > 0) status |= 0x04;
        if (this.noise.lengthCounter > 0) status |= 0x08;
        if (this.dmc.bytesRemaining > 0) status |= 0x10;
        if (this.frameIRQ) status |= 0x40;
        if (this.dmc.irqFlag) status |= 0x80;
        this.setFrameIRQ(false);   // reading clears the frame IRQ flag (not the DMC one)
        return status;
    }

    // ---- audio output control -------------------------------------------------------------------------
    // Safe to call repeatedly (and after reset()/loadROM()): one shared AudioContext for the whole page.
    initAudio() {
        if (this._audioInit) return;
        let out = NesAudioOutput.shared;
        if (!out) {
            try {
                out = NesAudioOutput.create();
            } catch (e) {
                console.warn('Audio not available:', e);
                return;
            }
            if (!out) return;
            NesAudioOutput.shared = out;
        }
        this._audioInit = true;
        this.setSampleRate(out.ctx.sampleRate);
        this.resyncOutput();
        if (out.ctx.state === 'suspended') {
            try { const p = out.ctx.resume(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* needs gesture */ }
        }
        out.ready.then(() => this._attach(out));
    }

    _attach(out) {
        if (!out.sink) return;
        if (out.owner && out.owner !== this) { out.owner.sink = null; out.owner.heldSink = null; }
        out.owner = this;
        if (this.outputHeld) { this.heldSink = out.sink; return; }
        this.sink = out.sink;
        this.bufferReadPos = this.bufferWritePos;   // discard anything produced while the node was starting
        this.rateAdj = 0;
        this._applyRate();
    }

    setVolume(v) {
        v = +v;
        NesAudioOutput.volume = v < 0 ? 0 : (v > 1 ? 1 : (v === v ? v : 1));
        NesAudioOutput.applyGain();
    }

    setMuted(m) {
        NesAudioOutput.muted = !!m;
        NesAudioOutput.applyGain();
    }

    // Front end (fast-forward, rewind): while held, no samples go to the speaker. The emulation itself is
    // unaffected (samples still go into audioBuffer, which drops the oldest when full); the sink runs dry and
    // fades out without a click. On release everything queued meanwhile is discarded, so playback resumes
    // with fresh samples instead of a burst of stale ones.
    holdOutput(on) {
        on = !!on;
        if (on === !!this.outputHeld) return;
        this.outputHeld = on;
        if (on) {
            this.heldSink = this.sink;
            this.sink = null;
        } else {
            this.sink = this.heldSink || null;
            this.heldSink = null;
            this.bufferReadPos = this.bufferWritePos;
            this.rateAdj = 0;
            this._applyRate();
        }
    }

    // Diagnostics for the UI: { kind, fill (samples), underruns, overruns, rateAdj }
    getAudioStats() {
        const o = NesAudioOutput.shared;
        return {
            kind: o ? o.kind : 'none',
            fill: this.sink ? this.sink.fill : 0,
            underruns: this.sink ? this.sink.underruns : 0,
            overruns: this.sink ? this.sink.overruns : 0,
            rateAdj: this.rateAdj
        };
    }
}
APU.OUTPUT_GAIN = 2.0;   // makeup gain after the (very quiet, high-passed) NES mix

// ============================================================================
// Pulse Channel
// ============================================================================
class PulseChannel {
    constructor(channelNum, apu) {
        this.channelNum = channelNum;  // 1: ones' complement sweep, 2: twos' complement
        this.apu = apu;
        this.out = 0;                  // cached output level (see recalc)
        this.reset();
    }

    // Recompute the cached output; flags the APU mixer only when it actually changed.
    recalc() {
        let o = 0;
        if (this.lengthCounter !== 0 && !this.sweepMuting && DUTY_TABLE[(this.dutyMode << 3) | this.dutyPos] !== 0) {
            o = this.envDisable ? this.constantVolume : this.envVolume;
        }
        if (o !== this.out) { this.out = o; this.apu.mixDirty = true; }
    }

    reset() {
        this.enabled = false;
        this.lengthCounter = 0;
        this.timerPeriod = 0;
        this.timerValue = 0;
        this.dutyMode = 0;
        this.dutyPos = 0;
        this.envLoop = false;      // also the length-counter halt flag
        this.envDisable = false;   // constant volume flag
        this.envPeriod = 0;
        this.envValue = 0;
        this.envVolume = 0;
        this.constantVolume = 0;
        this.envStart = false;
        this.sweepEnabled = false;
        this.sweepPeriod = 1;
        this.sweepNegate = false;
        this.sweepShift = 0;
        this.sweepReload = false;
        this.sweepValue = 0;
        this.sweepMuting = true;   // period 0 < 8
        this.lenHaltOld = -1;
        this.lenReload = 0;
        this.recalc();
    }

    setEnabled(enabled) {
        this.enabled = enabled;
        if (!enabled) { this.lengthCounter = 0; this.recalc(); }
    }

    writeControl(val) {
        this.dutyMode = (val >> 6) & 3;
        const halt = !!(val & 0x20);
        apuLenHaltWrite(this, this.envLoop, halt);
        this.envLoop = halt;
        this.envDisable = !!(val & 0x10);
        this.envPeriod = val & 0x0F;
        this.constantVolume = val & 0x0F;
        this.recalc();
    }

    writeSweep(val) {
        this.sweepEnabled = !!(val & 0x80);
        this.sweepPeriod = ((val >> 4) & 7) + 1;
        this.sweepNegate = !!(val & 0x08);
        this.sweepShift = val & 7;
        this.sweepReload = true;
        this.updateSweepMuting();
        this.recalc();
    }

    writeTimerLo(val) {
        this.timerPeriod = (this.timerPeriod & 0x700) | val;
        this.updateSweepMuting();
        this.recalc();
    }

    writeTimerHi(val) {
        this.timerPeriod = (this.timerPeriod & 0xFF) | ((val & 7) << 8);
        apuLenLoad(this, val);
        this.dutyPos = 0;
        this.envStart = true;
        this.updateSweepMuting();
        this.recalc();
    }

    // Muted if period < 8 or the sweep target overflows (> $7FF). The target is computed continuously by
    // the hardware, even with the sweep disabled or shift = 0 (shift 0 and period >= $400 overflows).
    updateSweepMuting() {
        this.sweepMuting = this.timerPeriod < 8 || (!this.sweepNegate && this.calculateSweepTarget() > 0x7FF);
    }

    calculateSweepTarget() {
        const delta = this.timerPeriod >> this.sweepShift;
        if (this.sweepNegate) {
            const t = this.timerPeriod - delta - (this.channelNum === 1 ? 1 : 0);
            return t < 0 ? 0 : t;
        }
        return this.timerPeriod + delta;
    }

    clockTimer() {
        if (this.timerValue === 0) {
            this.timerValue = this.timerPeriod;
            this.dutyPos = (this.dutyPos + 1) & 7;
            this.recalc();
        } else {
            this.timerValue--;
        }
    }

    clockEnvelope() {
        if (this.envStart) {
            this.envVolume = 15;
            this.envValue = this.envPeriod;
            this.envStart = false;
        } else if (this.envValue > 0) {
            this.envValue--;
        } else {
            this.envValue = this.envPeriod;
            if (this.envVolume > 0) this.envVolume--;
            else if (this.envLoop) this.envVolume = 15;
        }
        this.recalc();
    }

    clockLengthCounter() {
        if (apuLenClock(this, this.envLoop)) this.recalc();
    }

    clockSweep() {
        if (this.sweepValue === 0 && this.sweepEnabled && this.sweepShift > 0 && !this.sweepMuting) {
            this.timerPeriod = this.calculateSweepTarget();
            this.updateSweepMuting();
            this.recalc();
        }
        if (this.sweepValue === 0 || this.sweepReload) {
            this.sweepValue = this.sweepPeriod;
            this.sweepReload = false;
        } else {
            this.sweepValue--;
        }
    }

    saveState() {
        return {
            enabled: this.enabled, lengthCounter: this.lengthCounter,
            timerPeriod: this.timerPeriod, timerValue: this.timerValue,
            dutyMode: this.dutyMode, dutyPos: this.dutyPos,
            envLoop: this.envLoop, envDisable: this.envDisable,
            envPeriod: this.envPeriod, envValue: this.envValue,
            envVolume: this.envVolume, constantVolume: this.constantVolume,
            envStart: this.envStart,
            sweepEnabled: this.sweepEnabled, sweepPeriod: this.sweepPeriod,
            sweepNegate: this.sweepNegate, sweepShift: this.sweepShift,
            sweepReload: this.sweepReload, sweepValue: this.sweepValue,
            sweepMuting: this.sweepMuting,
            lenHaltOld: this.lenHaltOld, lenReload: this.lenReload
        };
    }

    loadState(state) {
        this.enabled = state.enabled; this.lengthCounter = state.lengthCounter;
        this.timerPeriod = state.timerPeriod; this.timerValue = state.timerValue;
        this.dutyMode = state.dutyMode; this.dutyPos = state.dutyPos;
        this.envLoop = state.envLoop; this.envDisable = state.envDisable;
        this.envPeriod = state.envPeriod; this.envValue = state.envValue;
        this.envVolume = state.envVolume; this.constantVolume = state.constantVolume;
        this.envStart = state.envStart;
        this.sweepEnabled = state.sweepEnabled; this.sweepPeriod = state.sweepPeriod;
        this.sweepNegate = state.sweepNegate; this.sweepShift = state.sweepShift;
        this.sweepReload = state.sweepReload; this.sweepValue = state.sweepValue;
        apuLenLoadState(this, state);
        this.updateSweepMuting();
        this.recalc();
    }
}

// ============================================================================
// Triangle Channel
// ============================================================================
class TriangleChannel {
    constructor(apu) { this.apu = apu; this.out = 0; this.reset(); }

    recalc() {
        // Period 0/1 gives an ultrasonic wave (> 440 kHz) that the analog stage averages to mid-level;
        // emit that average instead of aliasing garbage.
        const o = this.timerPeriod < 2 ? 7 : TRIANGLE_TABLE[this.sequencePos];
        if (o !== this.out) { this.out = o; this.apu.mixDirty = true; }
    }

    reset() {
        this.enabled = false;
        this.lengthCounter = 0;
        this.timerPeriod = 0;
        this.timerValue = 0;
        this.sequencePos = 0;
        this.linearCounterPeriod = 0;
        this.linearCounterValue = 0;
        this.linearCounterReload = false;
        this.controlFlag = false;   // also the length-counter halt flag
        this.lenHaltOld = -1;
        this.lenReload = 0;
        this.recalc();
    }

    setEnabled(enabled) {
        this.enabled = enabled;
        if (!enabled) this.lengthCounter = 0;
    }

    writeControl(val) {
        const halt = !!(val & 0x80);
        apuLenHaltWrite(this, this.controlFlag, halt);
        this.controlFlag = halt;
        this.linearCounterPeriod = val & 0x7F;
    }

    writeTimerLo(val) {
        this.timerPeriod = (this.timerPeriod & 0x700) | val;
        this.recalc();
    }

    writeTimerHi(val) {
        this.timerPeriod = (this.timerPeriod & 0xFF) | ((val & 7) << 8);
        apuLenLoad(this, val);
        this.linearCounterReload = true;
        this.recalc();
    }

    clockTimer() {
        if (this.timerValue === 0) {
            this.timerValue = this.timerPeriod;
            // The sequencer only advances while both counters are non-zero (output holds otherwise)
            if (this.lengthCounter > 0 && this.linearCounterValue > 0) {
                this.sequencePos = (this.sequencePos + 1) & 31;
                this.recalc();
            }
        } else {
            this.timerValue--;
        }
    }

    clockLinearCounter() {
        if (this.linearCounterReload) this.linearCounterValue = this.linearCounterPeriod;
        else if (this.linearCounterValue > 0) this.linearCounterValue--;
        if (!this.controlFlag) this.linearCounterReload = false;
    }

    clockLengthCounter() {
        apuLenClock(this, this.controlFlag);
    }

    saveState() {
        return {
            enabled: this.enabled, lengthCounter: this.lengthCounter,
            timerPeriod: this.timerPeriod, timerValue: this.timerValue,
            sequencePos: this.sequencePos,
            linearCounterPeriod: this.linearCounterPeriod,
            linearCounterValue: this.linearCounterValue,
            linearCounterReload: this.linearCounterReload,
            controlFlag: this.controlFlag,
            lenHaltOld: this.lenHaltOld, lenReload: this.lenReload
        };
    }

    loadState(state) {
        this.enabled = state.enabled; this.lengthCounter = state.lengthCounter;
        this.timerPeriod = state.timerPeriod; this.timerValue = state.timerValue;
        this.sequencePos = state.sequencePos;
        this.linearCounterPeriod = state.linearCounterPeriod;
        this.linearCounterValue = state.linearCounterValue;
        this.linearCounterReload = state.linearCounterReload;
        this.controlFlag = state.controlFlag;
        apuLenLoadState(this, state);
        this.recalc();
    }
}

// ============================================================================
// Noise Channel (timer runs at the CPU rate; NOISE_TABLE is in CPU cycles)
// ============================================================================
class NoiseChannel {
    constructor(apu) { this.apu = apu; this.out = 0; this.reset(); }

    recalc() {
        let o = 0;
        if (this.lengthCounter !== 0 && (this.shiftRegister & 1) === 0) o = this.envDisable ? this.constantVolume : this.envVolume;
        if (o !== this.out) { this.out = o; this.apu.mixDirty = true; }
    }

    reset() {
        this.enabled = false;
        this.lengthCounter = 0;
        this.periodIdx = 0;        // $400E bits 0-3 (period = apu.noiseTable[periodIdx])
        this.timerPeriod = this.apu.noiseTable[0];
        this.timerValue = this.timerPeriod;
        this.shiftRegister = 1;    // 15-bit LFSR, 1 on power-up
        this.mode = false;         // true: short (93-step) sequence, feedback from bit 6
        this.envLoop = false;
        this.envDisable = false;
        this.envPeriod = 0;
        this.envValue = 0;
        this.envVolume = 0;
        this.constantVolume = 0;
        this.envStart = false;
        this.lenHaltOld = -1;
        this.lenReload = 0;
        this.recalc();
    }

    setEnabled(enabled) {
        this.enabled = enabled;
        if (!enabled) { this.lengthCounter = 0; this.recalc(); }
    }

    writeControl(val) {
        const halt = !!(val & 0x20);
        apuLenHaltWrite(this, this.envLoop, halt);
        this.envLoop = halt;
        this.envDisable = !!(val & 0x10);
        this.envPeriod = val & 0x0F;
        this.constantVolume = val & 0x0F;
        this.recalc();
    }

    writePeriod(val) {
        this.mode = !!(val & 0x80);
        this.periodIdx = val & 0x0F;
        this.timerPeriod = this.apu.noiseTable[this.periodIdx];
    }

    writeLength(val) {
        apuLenLoad(this, val);
        this.envStart = true;
        this.recalc();
    }

    clockTimer() {
        if (--this.timerValue <= 0) {
            this.timerValue = this.timerPeriod;
            const sr = this.shiftRegister;
            const feedback = (sr & 1) ^ ((sr >> (this.mode ? 6 : 1)) & 1);
            this.shiftRegister = (sr >> 1) | (feedback << 14);
            this.recalc();
        }
    }

    clockEnvelope() {
        if (this.envStart) {
            this.envVolume = 15;
            this.envValue = this.envPeriod;
            this.envStart = false;
        } else if (this.envValue > 0) {
            this.envValue--;
        } else {
            this.envValue = this.envPeriod;
            if (this.envVolume > 0) this.envVolume--;
            else if (this.envLoop) this.envVolume = 15;
        }
        this.recalc();
    }

    clockLengthCounter() {
        if (apuLenClock(this, this.envLoop)) this.recalc();
    }

    saveState() {
        return {
            enabled: this.enabled, lengthCounter: this.lengthCounter,
            timerPeriod: this.timerPeriod, timerValue: this.timerValue, periodIdx: this.periodIdx,
            shiftRegister: this.shiftRegister, mode: this.mode,
            envLoop: this.envLoop, envDisable: this.envDisable,
            envPeriod: this.envPeriod, envValue: this.envValue,
            envVolume: this.envVolume, constantVolume: this.constantVolume,
            envStart: this.envStart,
            lenHaltOld: this.lenHaltOld, lenReload: this.lenReload
        };
    }

    loadState(state) {
        this.enabled = state.enabled; this.lengthCounter = state.lengthCounter;
        this.timerPeriod = state.timerPeriod; this.timerValue = state.timerValue;
        this.periodIdx = apuPeriodIndex(state.periodIdx, state.timerPeriod, NOISE_TABLE, NOISE_TABLE_PAL);
        apuLenLoadState(this, state);
        this.shiftRegister = state.shiftRegister; this.mode = state.mode;
        this.envLoop = state.envLoop; this.envDisable = state.envDisable;
        this.envPeriod = state.envPeriod; this.envValue = state.envValue;
        this.envVolume = state.envVolume; this.constantVolume = state.constantVolume;
        this.envStart = state.envStart;
        this.recalc();
    }
}

// ============================================================================
// DMC Channel (timer runs at the CPU rate; DMC_TABLE is in CPU cycles)
// ============================================================================
class DMCChannel {
    constructor(apu) {
        this.apu = apu;
        this.reset();
    }

    reset() {
        this.irqEnabled = false;
        this.irqFlag = false;
        this.loop = false;
        this.rateIdx = 0;            // $4010 bits 0-3 (period = apu.dmcTable[rateIdx])
        this.timerPeriod = this.apu.dmcTable[0];
        this.timerValue = this.timerPeriod;
        this.outputLevel = 0;        // 7-bit DAC
        this.sampleAddress = 0xC000;
        this.sampleLength = 1;
        this.currentAddress = 0xC000;
        this.bytesRemaining = 0;
        this.shiftRegister = 0;
        this.bitsRemaining = 8;
        this.silenceFlag = true;
        this.sampleBuffer = 0;
        this.sampleBufferEmpty = true;
        this.apu.mixDirty = true;
    }

    setEnabled(on) {
        if (!on) {
            if (this.bytesRemaining !== 0) { this.bytesRemaining = 0; this.schedule(); }
        } else if (this.bytesRemaining === 0) {
            this.restart();
            this.startLoadDma();
        }
    }

    writeControl(val) {
        this.irqEnabled = !!(val & 0x80);
        this.loop = !!(val & 0x40);
        this.rateIdx = val & 0x0F;
        this.timerPeriod = this.apu.dmcTable[this.rateIdx];
        if (!this.irqEnabled) this.apu.setDMCIRQ(false);
        if (!this.sampleBufferEmpty && this.bytesRemaining !== 0) this.schedule();   // new period
    }

    writeDirectLoad(val) { this.outputLevel = val & 0x7F; this.apu.mixDirty = true; }
    writeAddress(val) { this.sampleAddress = 0xC000 | (val << 6); }
    writeLength(val) { this.sampleLength = (val << 4) | 1; }

    clockTimer() {
        // The reader's DMA is scheduled ahead (see schedule()); the CPU performs it and calls dmaDone().
        if (--this.timerValue <= 0) {
            this.timerValue = this.timerPeriod;

            // Output unit
            if (!this.silenceFlag) {
                if (this.shiftRegister & 1) { if (this.outputLevel <= 125) { this.outputLevel += 2; this.apu.mixDirty = true; } }
                else if (this.outputLevel >= 2) { this.outputLevel -= 2; this.apu.mixDirty = true; }
            }
            this.shiftRegister >>= 1;
            if (--this.bitsRemaining === 0) {
                this.bitsRemaining = 8;
                if (this.sampleBufferEmpty) {
                    this.silenceFlag = true;
                } else {
                    this.silenceFlag = false;
                    this.shiftRegister = this.sampleBuffer;
                    this.sampleBufferEmpty = true;
                }
            }
        }
    }

    // ---- memory reader (DMA through the CPU, see NES.scheduleDmcDma) ----
    // The APU is stepped lazily, so the DMA is requested ahead of time: with a full buffer, for the cycle
    // after the output unit's step that will take the buffer (its timer reaches 0 with 1 bit left);
    // on a $4015 enable with an empty buffer ("load DMA") a few cycles after the write. The CPU halts on
    // its first read cycle at or after the requested cycle and calls dmaDone() with the fetched byte.
    schedule() {
        const nes = this.apu.nes;
        if (!nes || !nes.scheduleDmcDma) return;
        if (this.bytesRemaining === 0) { nes.scheduleDmcDma(Infinity, 0); return; }
        if (this.sampleBufferEmpty) return;      // a request is already pending
        const empty = nes.apuCycle + this.timerValue - 1 + (this.bitsRemaining - 1) * this.timerPeriod;
        nes.scheduleDmcDma(empty + DMC_RELOAD_DMA_DELAY, this.currentAddress);
    }

    // $4015 enable with bytesRemaining = 0 (sample restarted)
    startLoadDma() {
        const nes = this.apu.nes;
        if (!nes || !nes.scheduleDmcDma) return;
        if (!this.sampleBufferEmpty) { this.schedule(); return; }
        const k = nes.apuCycle - 1;              // cycle of the $4015 write
        nes.scheduleDmcDma(k + ((k & 1) ? DMC_LOAD_DMA_DELAY_ODD : DMC_LOAD_DMA_DELAY_EVEN), this.currentAddress);
    }

    dmaDone(value) {
        this.sampleBuffer = value;
        this.sampleBufferEmpty = false;
        this.currentAddress = 0x8000 | ((this.currentAddress + 1) & 0x7FFF);
        if (--this.bytesRemaining === 0) {
            if (this.loop) this.restart();
            else if (this.irqEnabled) this.apu.setDMCIRQ(true);
        }
        this.schedule();
    }

    restart() {
        this.currentAddress = this.sampleAddress;
        this.bytesRemaining = this.sampleLength;
    }

    saveState() {
        return {
            irqEnabled: this.irqEnabled, irqFlag: this.irqFlag,
            loop: this.loop, timerPeriod: this.timerPeriod, timerValue: this.timerValue, rateIdx: this.rateIdx,
            outputLevel: this.outputLevel, sampleAddress: this.sampleAddress,
            sampleLength: this.sampleLength, currentAddress: this.currentAddress,
            bytesRemaining: this.bytesRemaining, shiftRegister: this.shiftRegister,
            bitsRemaining: this.bitsRemaining, silenceFlag: this.silenceFlag,
            sampleBuffer: this.sampleBuffer, sampleBufferEmpty: this.sampleBufferEmpty,
            dmaScheduled: 1
        };
    }

    loadState(state) {
        this.irqEnabled = state.irqEnabled; this.irqFlag = state.irqFlag;
        this.loop = state.loop; this.timerPeriod = state.timerPeriod; this.timerValue = state.timerValue;
        this.rateIdx = apuPeriodIndex(state.rateIdx, state.timerPeriod, DMC_TABLE, DMC_TABLE_PAL);
        this.outputLevel = state.outputLevel; this.sampleAddress = state.sampleAddress;
        this.sampleLength = state.sampleLength; this.currentAddress = state.currentAddress;
        this.bytesRemaining = state.bytesRemaining; this.shiftRegister = state.shiftRegister;
        this.bitsRemaining = state.bitsRemaining || 8; this.silenceFlag = state.silenceFlag;
        this.sampleBuffer = state.sampleBuffer; this.sampleBufferEmpty = state.sampleBufferEmpty;
        this.apu.mixDirty = true;
        // State from before the scheduled DMC DMA (the CPU state has no request): request it now
        // (cpu.loadState already ran; the APU clock is restored right after this to ~cpu.cycles).
        const nes = this.apu.nes;
        if (!state.dmaScheduled && nes && nes.cpu && nes.scheduleDmcDma && this.bytesRemaining !== 0) {
            const at = nes.cpu.cycles;
            if (this.sampleBufferEmpty) nes.scheduleDmcDma(at, this.currentAddress);
            else nes.scheduleDmcDma(at + this.timerValue - 1 + (this.bitsRemaining - 1) * this.timerPeriod +
                DMC_RELOAD_DMA_DELAY, this.currentAddress);
        }
    }
}
