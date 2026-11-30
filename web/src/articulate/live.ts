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
  onUpdate: (() => void) | null = null;
  private analyser: AnalyserNode | null = null;
  private td: Float32Array<ArrayBuffer> | null = null;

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
      if (m.text !== undefined) this.transcript = m.text;
      for (const [t, f] of m.frames ?? []) this.frames.push({ t, f });
      if (this.frames.length > 1200) this.frames.splice(0, this.frames.length - 1200);
      this.phones.push(...(m.phones ?? []));
      if (m.rms !== undefined) this.level = m.rms;
      this.onUpdate?.();
    };
    ws.onopen = () => {
      for (const b of this.pending) ws.send(b);
      this.pending = [];
    };
    const ctx = new AudioContext();
    this.ctx = ctx;
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
    await ctx.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(ctx, "articulate-tap");
    node.port.onmessage = (e) => {
      if (this.stopped) return;
      const buf = e.data as ArrayBuffer;
      if (ws.readyState === WebSocket.OPEN) ws.send(buf);
      else if (ws.readyState === WebSocket.CONNECTING) this.pending.push(buf);
    };
    const srcNode = ctx.createMediaStreamSource(stream);
    srcNode.connect(node);
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    srcNode.connect(an);
    this.analyser = an;
    this.td = new Float32Array(an.fftSize);
  }

  stop(): void {
    this.stopped = true;
    void this.ctx?.close();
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

  /** live audio features from the microphone: pitch (Hz, 0 = unvoiced), loudness 0..1 */
  features(): { pitch: number; loud: number } {
    const an = this.analyser, d = this.td;
    if (!an || !d || this.stopped) return { pitch: 0, loud: 0 };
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

const REST: Record<string, number> = { jaw: 0.6, tbX: 4.6, tbY: 7.2, ttX: 6.6, ttY: 8.6, ttCurl: 0, root: 0, lipAp: 0.2, lipProt: 0, lipWidth: 0.5, labiodental: 0, velum: 0, larynx: 0, epilarynx: 0, ventricular: 0, lateral: 0, dorsum: 0 };
