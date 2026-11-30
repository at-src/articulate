/**
 * A clip = one recording (or CHIMERA render) + the articulation that goes with it, on its own
 * clock. Heads read `artic()` / `tele()` every frame at the clip's current time.
 */
import { TeleTrack } from "../show/tele.ts";
import { VoiceModel } from "../ui/analysis.ts";
import type { HumanArtic } from "../wasm/engine.ts";
import type { TelemetryMessage } from "../worklet/protocol.ts";
import type { ArticFrame } from "./api.ts";

export interface PhoneMark {
  p: string;
  start: number;
  end: number;
  status?: "good" | "close" | "off";
}

/** what a head reads every frame: a recorded clip or the live microphone */
export interface HeadSource {
  readonly body: { female: number; child: number };
  readonly sampleRate: number;
  epoch: number;
  artic(): HumanArtic;
  tele(): TelemetryMessage | null;
  phoneAt(t?: number): PhoneMark | null;
}

/** heads are silent unless the user turns sound on */
export const sound = { on: false };

export class Clip implements HeadSource {
  readonly audio: HTMLAudioElement;
  epoch = 0;
  private frames: ArticFrame[] | null = null;
  private rate = 100;
  private track: TeleTrack | null = null;
  private listeners = new Set<() => void>();
  phones: PhoneMark[] = [];

  constructor(src: string) {
    this.audio = new Audio(src);
    this.audio.preload = "auto";
    this.audio.crossOrigin = "anonymous";
    (this.audio as HTMLAudioElement & { preservesPitch: boolean }).preservesPitch = true;
    for (const ev of ["play", "pause", "ended", "seeked", "loadedmetadata"]) this.audio.addEventListener(ev, () => this.emit());
  }

  static fromFrames(src: string, frames: ArticFrame[], rate: number, phones: PhoneMark[]): Clip {
    const c = new Clip(src);
    c.frames = frames;
    c.rate = rate;
    c.phones = phones;
    return c;
  }

  static async fromTele(src: string, teleUrl: string, phones: PhoneMark[]): Promise<Clip> {
    const c = new Clip(src);
    const buf = await (await fetch(teleUrl)).arrayBuffer();
    c.track = new TeleTrack(buf);
    c.phones = phones;
    return c;
  }

  get body() {
    return this.track?.body ?? { female: 0, child: 0 };
  }
  get sampleRate() {
    return this.track?.sampleRate ?? 48000;
  }
  get time() {
    return this.audio.currentTime;
  }
  get duration() {
    return Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
  }
  get playing() {
    return !this.audio.paused && !this.audio.ended;
  }

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  private emit() {
    this.listeners.forEach((l) => l());
  }

  async play(rate = 1): Promise<void> {
    this.audio.playbackRate = rate;
    this.audio.muted = !sound.on;
    if (this.audio.ended || this.time >= this.duration - 0.02) this.seek(0);
    await this.audio.play();
  }
  pause() {
    this.audio.pause();
  }
  seek(t: number) {
    this.audio.currentTime = Math.max(0, Math.min(t, this.duration || t));
    this.epoch++;
    this.emit();
  }
  /** play until `ended` resolves */
  playThrough(rate = 1): Promise<void> {
    return new Promise((res) => {
      const done = () => {
        this.audio.removeEventListener("ended", done);
        res();
      };
      this.audio.addEventListener("ended", done);
      void this.play(rate).catch(() => res());
    });
  }

  artic(): HumanArtic {
    const t = this.time;
    if (this.track) return VoiceModel.articFromArray(this.track.message(this.track.indexAt(t)).t.artic);
    const f = this.frames!;
    const x = Math.max(0, Math.min(f.length - 1.001, t * this.rate));
    const i = Math.floor(x);
    const u = x - i;
    const a = f[i];
    const b = f[Math.min(f.length - 1, i + 1)];
    const out: Record<string, number> = {};
    for (const k in a) out[k] = a[k] * (1 - u) + (b[k] ?? a[k]) * u;
    return out as unknown as HumanArtic;
  }

  tele(): TelemetryMessage | null {
    if (!this.track || !this.playing) return null;
    return this.track.message(this.track.indexAt(this.time));
  }

  phoneAt(t = this.time): PhoneMark | null {
    for (const p of this.phones) if (t >= p.start && t < p.end) return p;
    return null;
  }
}
