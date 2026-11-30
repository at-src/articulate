/**
 * Live: stream the microphone to /api/live. The server answers every ~50 ms with the sounds it
 * hears; each sound becomes its mouth posture (postures.ts), approached smoothly, with the jaw also
 * following loudness locally so the mouth reacts the moment a sound starts.
 * The scopes (spectrogram, waveform, pitch) are computed here from the microphone.
 */
import type { HumanArtic } from "../wasm/engine.ts";
import type { TelemetryMessage } from "../worklet/protocol.ts";
import type { HeadSource, PhoneMark } from "./clip.ts";
import { REST, approach, loadPostures, withLoudness, type Artic } from "./postures.ts";
import { VoiceShaper, type Heard } from "./voice.ts";

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.acc = []; this.ratio = sampleRate / 16000; this.pos = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    while (this.pos < ch.length) {
      const i = Math.floor(this.pos), u = this.pos - i;
      const a = ch[i], b = i + 1 < ch.length ? ch[i + 1] : ch[i];
      this.acc.push(a + (b - a) * u);
      this.pos += this.ratio;
    }
    this.pos -= ch.length;
    if (this.acc.length >= 640) {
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

export const SPEC_COLS = 1400;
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

let shared: AudioContext | null = null;
let workletReady: Promise<void> | null = null;
export function prewarmAudio(): void {
  if (!shared) {
    shared = new AudioContext();
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
    workletReady = shared.audioWorklet.addModule(url);
  }
  if (shared.state === "suspended") void shared.resume();
  void loadPostures();
}

export class LiveSource implements HeadSource {
  epoch = 0;
  phones: PhoneMark[] = [];
  transcript = "";
  browserText = false;
  level = 0;
  /** the sound being made right now (server) */
  cur: { p: string; at: number } | null = null;
  /** displayed mouth state, recorded for the scopes */
  private state: Artic = { ...REST };
  private track: { t: number; f: Artic }[] = [];
  private ws: WebSocket | null = null;
  private ctx: AudioContext | null = null;
  private stopped = false;
  private pending: ArrayBuffer[] = [];
  private analyser: AnalyserNode | null = null;
  private srcNode: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private mute: GainNode | null = null;
  private td: Float32Array<ArrayBuffer> | null = null;
  private fd: Uint8Array<ArrayBuffer> | null = null;
  private t0 = 0;
  private raf = 0;
  private lastTick = 0;
  private stoppedAt = 0;
  private last = { pitch: 0, loud: 0, rms: 0 };
  private shaper = new VoiceShaper();
  private ffd: Float32Array<ArrayBuffer> | null = null;
  heard: Heard = { kind: "silence", label: "", f1: 0, f2: 0, posture: null };
  private localMark: PhoneMark | null = null;
  readonly rec = { t: [] as number[], lo: [] as number[], hi: [] as number[], pitch: [] as number[], loud: [] as number[] };
  readonly spec: HTMLCanvasElement = Object.assign(document.createElement("canvas"), { width: SPEC_COLS, height: SPEC_BINS });
  private specCtx = this.spec.getContext("2d")!;
  private specImg = this.specCtx.createImageData(1, SPEC_BINS);

  get body() {
    return { female: 0, child: 0 };
  }
  get sampleRate() {
    return 48000;
  }
  get playing() {
    return !this.stopped;
  }
  /** seconds since capture started */
  get now(): number {
    return this.t0 ? (this.stopped ? this.stoppedAt : (performance.now() - this.t0) / 1000) : 0;
  }
  get time(): number {
    return this.now;
  }
  /** the recorded mouth track (for the scopes and the frozen take) */
  get articFrames(): { t: number; f: Artic }[] {
    return this.track;
  }

  useBrowserText(): void {
    this.browserText = true;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ stt: false }));
  }

  async start(stream: MediaStream, lang: string): Promise<void> {
    prewarmAudio();
    const ctx = shared!;
    this.ctx = ctx;
    const srcNode = ctx.createMediaStreamSource(stream);
    this.srcNode = srcNode;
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
    this.ffd = new Float32Array(an.frequencyBinCount);
    this.t0 = performance.now();
    (window as unknown as { __live: LiveSource }).__live = this;
    const tick = () => {
      if (this.stopped) return;
      this.sample();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);

    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/live?lang=${encodeURIComponent(lang)}`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      for (const b of this.pending) ws.send(b);
      this.pending = [];
      if (this.browserText) ws.send(JSON.stringify({ stt: false }));
    };
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data as string) as { phones?: PhoneMark[]; cur?: { p: string } | null; rms?: number; text?: string };
      if (m.text !== undefined && !this.browserText) this.transcript = m.text;
      if (m.phones) this.phones.push(...m.phones);
      if (m.cur) {
        this.cur = { p: m.cur.p, at: performance.now() };
      }
      if (m.rms !== undefined) this.level = m.rms;
    };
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
    const ws = this.ws;
    setTimeout(() => {
      try {
        ws?.close();
      } catch {
        /* closed */
      }
    }, 1200);
  }

  /** per animation frame: scopes sample + mouth update */
  private sample(): void {
    const an = this.analyser, d = this.td, fd = this.fd;
    if (!an || !d || !fd) return;
    const f = this.measure();
    this.last = f;
    const nowMs = performance.now();
    const dt = this.lastTick ? Math.min(0.1, (nowMs - this.lastTick) / 1000) : 0.016;
    this.lastTick = nowMs;
    // mouth: shaped in the browser from this frame's sound (formants / hiss / silence), no network
    an.getFloatFrequencyData(this.ffd!);
    const h = this.shaper.hear(d, this.ffd!, an.context.sampleRate, f.rms, f.pitch > 0, dt);
    this.heard = h;
    if (h.label && (!this.localMark || this.localMark.p !== h.label || this.now - this.localMark.end > 0.05)) this.localMark = { p: h.label, start: this.now, end: this.now };
    if (this.localMark && h.label) this.localMark.end = this.now;
    const base = h.posture || REST;
    approach(this.state, h.kind === "silence" ? REST : withLoudness(base, f.loud, f.pitch > 0), dt, h.kind === "silence" ? 0.07 : 0.04);
    this.track.push({ t: this.now, f: { ...this.state } });
    if (this.track.length > 4000) this.track.splice(0, this.track.length - 4000);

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
  }

  features(): { pitch: number; loud: number } {
    return this.stopped ? { pitch: 0, loud: 0 } : this.last;
  }

  private measure(): { pitch: number; loud: number; rms: number } {
    const an = this.analyser, d = this.td;
    if (!an || !d) return { pitch: 0, loud: 0, rms: 0 };
    an.getFloatTimeDomainData(d);
    let e = 0;
    // loudness of the last ~25 ms only, so the mouth opens and closes with the voice
    const tail = Math.min(d.length, Math.floor(an.context.sampleRate * 0.025));
    for (let i = d.length - tail; i < d.length; i++) e += d[i] * d[i];
    const rms = Math.sqrt(e / tail);
    e = 0;
    for (let i = 0; i < d.length; i++) e += d[i] * d[i];
    const loud = Math.min(1, rms * 8);
    if (rms < 0.004) return { pitch: 0, loud, rms };
    const sr = an.context.sampleRate;
    const lo = Math.floor(sr / 400), hi = Math.floor(sr / 70);
    let best = 0, lag = 0;
    for (let L = lo; L <= hi; L += 2) {
      let c = 0;
      for (let i = 0; i + L < d.length; i += 2) c += d[i] * d[i + L];
      if (c > best) { best = c; lag = L; }
    }
    const voiced = (2 * best) / e > 0.45;
    return { pitch: voiced && lag ? sr / lag : 0, loud, rms };
  }

  artic(): HumanArtic {
    return this.state as unknown as HumanArtic;
  }
  tele(): TelemetryMessage | null {
    return null;
  }
  /** the sound being made right now: the browser's own reading, instantly */
  phoneAt(): PhoneMark | null {
    // held for a moment through closures (t, k, p), so the readout does not blink out mid-word
    if (this.localMark && (this.heard.label || this.now - this.localMark.end < 0.35)) return this.localMark;
    return null;
  }
}
