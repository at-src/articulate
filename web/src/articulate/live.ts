/**
 * Live articulation: stream the microphone to /api/live and expose the returned articulator
 * frames as a head source. The head shows the state a short moment behind the newest audio
 * (frames arrive in bursts), interpolated between frames.
 */
import type { HumanArtic } from "../wasm/engine.ts";
import type { TelemetryMessage } from "../worklet/protocol.ts";
import type { ArticFrame } from "./api.ts";
import type { HeadSource, PhoneMark } from "./clip.ts";

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.acc = []; this.n = 0; this.ratio = sampleRate / 16000; this.pos = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    // linear-interpolated resample to 16 kHz
    while (this.pos < ch.length) {
      const i = Math.floor(this.pos), u = this.pos - i;
      const a = ch[i], b = i + 1 < ch.length ? ch[i + 1] : ch[i];
      this.acc.push(a + (b - a) * u);
      this.pos += this.ratio;
    }
    this.pos -= ch.length;
    if (this.acc.length >= 960) {
      const out = new Int16Array(this.acc.length);
      for (let k = 0; k < this.acc.length; k++) out[k] = Math.max(-1, Math.min(1, this.acc[k])) * 32767;
      this.port.postMessage(out.buffer, [out.buffer]);
      this.acc = [];
    }
    return true;
  }
}
registerProcessor("articulate-tap", Tap);
`;

const DELAY = 0.22; // s behind the newest audio sent

// one audio context for the page, with the capture worklet loaded ahead of time, so the scopes and
// the live head catch the very first sound after the mic button is pressed
let shared: AudioContext | null = null;
let workletReady: Promise<void> | null = null;
export function prewarmAudio(): void {
  if (!shared) {
    shared = new AudioContext();
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
    workletReady = shared.audioWorklet.addModule(url);
  }
  if (shared.state === "suspended") void shared.resume();
}

export class LiveSource implements HeadSource {
  readonly live = true;
  epoch = 0;
  phones: PhoneMark[] = [];
  private frames: { t: number; f: ArticFrame }[] = [];
  private ws: WebSocket | null = null;
  private ctx: AudioContext | null = null;
  private stopped = false;
  private pending: ArrayBuffer[] = [];
  private head = 0; // display time (s of audio)
  private lastTick = 0;
  level = 0;
  transcript = "";
  /** set when the browser's own speech recognition provides the transcript */
  browserText = false;
  /** the browser recognises speech itself: tell the server to skip its own transcription */
  useBrowserText(): void {
    this.browserText = true;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ stt: false }));
  }
  onUpdate: (() => void) | null = null;
  private analyser: AnalyserNode | null = null;
  private srcNode: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private mute: GainNode | null = null;
  private td: Float32Array<ArrayBuffer> | null = null;
  private fd: Uint8Array<ArrayBuffer> | null = null;
  private t0 = 0; // performance.now() when audio capture started
  private raf = 0;
  /** recorded scope data on the audio time axis (s from the start of capture) */
  readonly rec = { t: [] as number[], lo: [] as number[], hi: [] as number[], pitch: [] as number[], loud: [] as number[] };
  /** spectrogram columns, one per sample in rec.t (0..8 kHz, SPEC_BINS rows, magma colours) */
  readonly spec: HTMLCanvasElement = Object.assign(document.createElement("canvas"), { width: SPEC_COLS, height: SPEC_BINS });
  private specCtx = this.spec.getContext("2d")!;
  private specImg = this.specCtx.createImageData(1, SPEC_BINS);
  private last = { pitch: 0, loud: 0 };
  /** all articulator frames received (for the scopes) */
  get articFrames(): { t: number; f: ArticFrame }[] {
    return this.frames;
  }
  /** seconds of audio captured so far */
  get now(): number {
    return this.t0 ? (this.stopped ? this.stoppedAt : (performance.now() - this.t0) / 1000) : 0;
  }
  private stoppedAt = 0;

  get body() {
    return { female: 0, child: 0 };
  }
  get sampleRate() {
    return 48000;
  }
  get playing() {
    return !this.stopped;
  }
  /** display clock: runs at real speed, never past the newest frame, catches up if it falls far behind */
  get time() {
    const fr = this.frames;
    const now = performance.now();
    const dt = this.lastTick ? (now - this.lastTick) / 1000 : 0;
    this.lastTick = now;
    if (!fr.length) return 0;
    const newest = fr[fr.length - 1].t;
    this.head += dt;
    if (this.head > newest) this.head = newest;
    if (newest - this.head > 0.45) this.head = newest - DELAY;
    return Math.max(0, this.head);
  }

  async start(stream: MediaStream, lang: string): Promise<void> {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/live?lang=${encodeURIComponent(lang)}`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data as string) as { frames?: [number, ArticFrame][]; phones?: PhoneMark[]; rms?: number; text?: string };
      if (m.text !== undefined && !this.browserText) this.transcript = m.text;
      for (const [t, f] of m.frames ?? []) this.frames.push({ t, f });
      if (this.frames.length > 3000) this.frames.splice(0, this.frames.length - 3000);
      this.phones.push(...(m.phones ?? []));
      if (m.rms !== undefined) this.level = m.rms;
      this.onUpdate?.();
    };
    ws.onopen = () => {
      for (const b of this.pending) ws.send(b);
      this.pending = [];
    };
    prewarmAudio();
    const ctx = shared!;
    this.ctx = ctx;
    const srcNode = ctx.createMediaStreamSource(stream);
    this.srcNode = srcNode;
    // scopes first (no waiting), then the streaming worklet
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    an.smoothingTimeConstant = 0.2;
    an.minDecibels = -95;
    an.maxDecibels = -25;
    srcNode.connect(an);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    an.connect(mute);
    mute.connect(ctx.destination);
    this.mute = mute;
    this.analyser = an;
    this.td = new Float32Array(an.fftSize);
    this.fd = new Uint8Array(an.frequencyBinCount);
    this.t0 = performance.now();
    (window as unknown as { __live: LiveSource }).__live = this;
    const tick = () => {
      if (this.stopped) return;
      this.sample();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
    await workletReady;
    if (this.stopped) return;
    const node = new AudioWorkletNode(ctx, "articulate-tap");
    this.node = node;
    node.port.onmessage = (e) => {
      if (this.stopped) return;
      const buf = e.data as ArrayBuffer;
      if (ws.readyState === WebSocket.OPEN) ws.send(buf);
      else if (ws.readyState === WebSocket.CONNECTING) this.pending.push(buf);
    };
    srcNode.connect(node);
    node.connect(mute);
  }

  stop(): void {
    this.stoppedAt = this.now;
    this.stopped = true;
    cancelAnimationFrame(this.raf);
    try {
      this.srcNode?.disconnect();
      this.node?.disconnect();
      this.mute?.disconnect();
    } catch {
      /* already disconnected */
    }
    // let the last frames arrive before closing
    const ws = this.ws;
    setTimeout(() => {
      try {
        ws?.close();
      } catch {
        /* closed */
      }
    }, 1500);
  }

  artic(): HumanArtic {
    const fr = this.frames;
    if (!fr.length) return REST as unknown as HumanArtic;
    const t = this.time;
    let j = fr.length - 1;
    while (j > 0 && fr[j].t > t) j--;
    const a = fr[j];
    const b = fr[Math.min(fr.length - 1, j + 1)];
    const u = b.t > a.t ? Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t))) : 0;
    const out: Record<string, number> = {};
    for (const k in a.f) out[k] = a.f[k] * (1 - u) + (b.f[k] ?? a.f[k]) * u;
    return out as unknown as HumanArtic;
  }

  tele(): TelemetryMessage | null {
    return null;
  }

  /** one scope sample: waveform envelope, loudness, pitch, spectrogram column */
  private sample(): void {
    const an = this.analyser, d = this.td, fd = this.fd;
    if (!an || !d || !fd) return;
    const f = this.measure();
    let lo = 0, hi = 0;
    const n = Math.min(d.length, Math.floor(an.context.sampleRate / 60));
    for (let i = d.length - n; i < d.length; i++) {
      if (d[i] < lo) lo = d[i];
      if (d[i] > hi) hi = d[i];
    }
    const r = this.rec;
    const i = r.t.length;
    if (i >= SPEC_COLS) return;
    r.t.push(this.now);
    r.lo.push(lo);
    r.hi.push(hi);
    r.pitch.push(f.pitch);
    r.loud.push(f.loud);
    an.getByteFrequencyData(fd);
    const binHz = an.context.sampleRate / an.fftSize;
    const px = this.specImg.data;
    for (let y = 0; y < SPEC_BINS; y++) {
      const hz = ((SPEC_BINS - 1 - y) / (SPEC_BINS - 1)) * 8000;
      const v = fd[Math.min(fd.length - 1, Math.round(hz / binHz))] / 255;
      const [cr, cg, cb] = magma(v);
      px[y * 4] = cr;
      px[y * 4 + 1] = cg;
      px[y * 4 + 2] = cb;
      px[y * 4 + 3] = 255;
    }
    this.specCtx.putImageData(this.specImg, i, 0);
    this.last = f;
  }

  /** live audio features from the microphone: pitch (Hz, 0 = unvoiced), loudness 0..1 */
  features(): { pitch: number; loud: number } {
    return this.stopped ? { pitch: 0, loud: 0 } : this.last;
  }

  private measure(): { pitch: number; loud: number } {
    const an = this.analyser, d = this.td;
    if (!an || !d) return { pitch: 0, loud: 0 };
    an.getFloatTimeDomainData(d);
    let e = 0;
    for (let i = 0; i < d.length; i++) e += d[i] * d[i];
    const rms = Math.sqrt(e / d.length);
    const loud = Math.min(1, rms * 8);
    if (rms < 0.01) return { pitch: 0, loud };
    // autocorrelation pitch, 70..400 Hz
    const sr = an.context.sampleRate;
    const lo = Math.floor(sr / 400), hi = Math.floor(sr / 70);
    let best = 0, lag = 0;
    for (let L = lo; L <= hi; L++) {
      let c = 0;
      for (let i = 0; i + L < d.length; i++) c += d[i] * d[i + L];
      if (c > best) { best = c; lag = L; }
    }
    const voiced = best / e > 0.45;
    return { pitch: voiced && lag ? sr / lag : 0, loud };
  }

  phoneAt(t = this.time): PhoneMark | null {
    for (let i = this.phones.length - 1; i >= 0; i--) {
      const p = this.phones[i];
      if (t >= p.start - 0.02 && t < p.end + 0.08) return p;
    }
    return null;
  }
}

export const SPEC_COLS = 1400; // ~23 s at 60 samples/s
export const SPEC_BINS = 96;

/** magma colour map (approximation), v in 0..1 */
export function magma(v: number): [number, number, number] {
  const s: [number, number, number, number][] = [
    [0, 0, 0, 4], [0.13, 28, 16, 68], [0.25, 79, 18, 123], [0.38, 129, 37, 129], [0.5, 181, 54, 122],
    [0.63, 229, 80, 100], [0.75, 251, 135, 97], [0.88, 254, 194, 135], [1, 252, 253, 191],
  ];
  const x = Math.max(0, Math.min(1, v));
  for (let i = 1; i < s.length; i++) {
    if (x <= s[i][0]) {
      const a = s[i - 1], b = s[i], u = (x - a[0]) / (b[0] - a[0]);
      return [a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u, a[3] + (b[3] - a[3]) * u];
    }
  }
  return [252, 253, 191];
}

const REST: Record<string, number> = { jaw: 0.6, tbX: 4.6, tbY: 7.2, ttX: 6.6, ttY: 8.6, ttCurl: 0, root: 0, lipAp: 0.2, lipProt: 0, lipWidth: 0.5, labiodental: 0, velum: 0, larynx: 0, epilarynx: 0, ventricular: 0, lateral: 0, dorsum: 0 };
