// ============================================================================
// Recording: screenshot (PNG) and video (WebM) of the emulator.
//  * Screenshot: the canvas itself is the frame at native size (256 x 240, or
//    256 x 224 with overscan hidden), so canvas.toBlob() gives exactly that.
//  * Video: canvas.captureStream() plus the emulator's audio. The audio graph of
//    js/apu.js ends in one GainNode (volume / mute) -> destination; it is also
//    connected to a MediaStreamAudioDestinationNode while recording, so the
//    recording has what the speaker gets (silent while muted). MediaRecorder
//    writes WebM; stopping downloads the file.
// Both need a loaded game. Where MediaRecorder / captureStream are missing the
// record button is disabled with a hint.
// ============================================================================

const RECORD_MIME_CANDIDATES = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
const RECORD_FRAME_RATE = 60;
const RECORD_VIDEO_BPS = 8000000;

// {ok, reason}: can this browser record the canvas? `MR` is the MediaRecorder constructor (or null)
function recorderSupport(canvasEl, MR) {
    if (!MR) return { ok: false, reason: 'Dieser Browser hat keinen MediaRecorder.' };
    if (!canvasEl || typeof canvasEl.captureStream !== 'function') return { ok: false, reason: 'Dieser Browser kann das Bild nicht aufnehmen (canvas.captureStream fehlt).' };
    return { ok: true, reason: '' };
}

function chooseRecordingMime(MR) {
    if (!MR || typeof MR.isTypeSupported !== 'function') return '';
    for (const m of RECORD_MIME_CANDIDATES) {
        try {
            if (MR.isTypeSupported(m)) return m;
        } catch (err) {
            // try the next one
        }
    }
    return '';
}

// "1:05" / "12:34"
function formatDuration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function timestampText(date) {
    const p = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}`;
}

class VideoRecorder {
    constructor(MR) {
        this.MR = MR;
        this.recorder = null;
        this.stream = null;
        this.tap = null;           // {node, dest} of the audio connection
        this.chunks = [];
        this.mime = '';
        this.startedAt = 0;
        this.audio = false;
    }

    get active() {
        return !!this.recorder;
    }

    // audioTap: {ctx, node} (the audio graph's output node) or null. Throws if the browser refuses.
    start(canvasEl, audioTap, now) {
        if (this.recorder) return;
        const stream = canvasEl.captureStream(RECORD_FRAME_RATE);
        this.audio = false;
        if (audioTap && audioTap.ctx && audioTap.ctx.createMediaStreamDestination) {
            try {
                const dest = audioTap.ctx.createMediaStreamDestination();
                audioTap.node.connect(dest);
                this.tap = { node: audioTap.node, dest };
                for (const track of dest.stream.getAudioTracks()) stream.addTrack(track);
                this.audio = true;
            } catch (err) {
                this.tap = null;           // video only
            }
        }
        this.mime = chooseRecordingMime(this.MR);
        const options = { videoBitsPerSecond: RECORD_VIDEO_BPS };
        if (this.mime) options.mimeType = this.mime;
        let rec;
        try {
            rec = new this.MR(stream, options);
        } catch (err) {
            this.release(stream, this.tap);
            this.tap = null;
            throw err;
        }
        this.stream = stream;
        this.chunks = [];
        rec.ondataavailable = (e) => { if (e && e.data && e.data.size > 0) this.chunks.push(e.data); };
        this.recorder = rec;
        this.startedAt = now;
        rec.start(1000);
    }

    // Resolves to a Blob of the recording
    stop() {
        const rec = this.recorder;
        if (!rec) return Promise.resolve(null);
        const { chunks, stream, tap, mime } = this;      // the recorder counts as stopped at once; the file follows
        this.recorder = null;
        this.stream = null;
        this.tap = null;
        this.chunks = [];
        return new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                this.release(stream, tap);
                resolve(new Blob(chunks, { type: (mime || 'video/webm').split(';')[0] }));
            };
            rec.onstop = finish;
            try {
                rec.stop();
            } catch (err) {
                finish();
            }
        });
    }

    release(stream, tap) {
        if (tap) {
            try { tap.node.disconnect(tap.dest); } catch (err) { /* already gone */ }
        }
        if (stream && stream.getTracks) for (const t of stream.getTracks()) { try { t.stop(); } catch (err) { /* ignore */ } }
    }

    elapsed(now) {
        return this.recorder ? now - this.startedAt : 0;
    }
}

let videoRecorder = null;
let recordSupport = { ok: false, reason: '' };

function initRecorderUi() {
    const MR = typeof MediaRecorder !== 'undefined' ? MediaRecorder : null;
    videoRecorder = new VideoRecorder(MR);
    recordSupport = recorderSupport(canvas, MR);
    $('btn-screenshot').addEventListener('click', takeScreenshot);
    $('btn-record').addEventListener('click', toggleRecording);
    updateRecordingUi();
}

function audioTapOfEmulator() {
    const out = typeof NesAudioOutput !== 'undefined' ? NesAudioOutput.shared : null;
    return out && out.ctx && out.gain ? { ctx: out.ctx, node: out.gain } : null;
}

function takeScreenshot() {
    if (!nes || !romHash) {
        setStatus('Load a ROM first', true);
        return;
    }
    const name = `${baseName(romName)} - ${timestampText(new Date())}.png`;
    const done = (blob) => {
        if (!blob) {
            setStatus('Screenshot fehlgeschlagen.', true);
            return;
        }
        downloadFile(name, blob, 'image/png');
        setStatus('Screenshot gespeichert: ' + name);
        showOsd('SCREENSHOT');
    };
    if (canvas.toBlob) canvas.toBlob(done, 'image/png');
    else done(null);
}

function toggleRecording() {
    if (!videoRecorder) return;
    if (videoRecorder.active) stopRecording();
    else startRecording();
}

function startRecording() {
    if (!recordSupport.ok) {
        setStatus(recordSupport.reason, true);
        return;
    }
    if (!nes || !nes.running) {
        setStatus('Load a ROM first', true);
        return;
    }
    try {
        videoRecorder.start(canvas, audioTapOfEmulator(), performance.now());
    } catch (err) {
        setStatus('Aufnahme nicht möglich: ' + (err && err.message), true);
        return;
    }
    updateRecordingUi();
    setStatus(videoRecorder.audio ? 'Aufnahme läuft (Bild und Ton)' : 'Aufnahme läuft (nur Bild, kein Ton verfügbar)');
}

function stopRecording() {
    const name = `${baseName(romName)} - ${timestampText(new Date())}.webm`;
    const pending = videoRecorder.stop();
    updateRecordingUi();
    return pending.then((blob) => {
        if (!blob || blob.size === 0) {
            setStatus('Aufnahme war leer, nichts gespeichert.', true);
            return null;
        }
        downloadFile(name, blob, blob.type || 'video/webm');
        setStatus('Aufnahme gespeichert: ' + name);
        showOsd('AUFNAHME GESPEICHERT');
        return blob;
    });
}

// Button label / hint and the red indicator on the picture; also called once per frame while recording
function updateRecordingUi(now) {
    const btn = $('btn-record');
    const rec = !!(videoRecorder && videoRecorder.active);
    btn.disabled = !recordSupport.ok;
    btn.classList.toggle('recording', rec);
    btn.textContent = !recordSupport.ok ? 'KEINE AUFNAHME' : (rec ? '■ STOPP' : '● AUFNAHME');
    btn.title = !recordSupport.ok ? recordSupport.reason :
        (rec ? 'Aufnahme beenden und als WebM speichern' : 'Bild und Ton als WebM aufnehmen');
    const ind = $('rec-indicator');
    ind.classList.toggle('hidden', !rec);
    if (rec) ind.textContent = '● REC ' + formatDuration(videoRecorder.elapsed(now === undefined ? performance.now() : now));
}
