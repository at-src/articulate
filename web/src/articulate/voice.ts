/**
 * Instant sound -> mouth, computed in the browser on every animation frame (no network).
 *
 * Vowels: the first two formants (LPC on the last ~30 ms) place the sound between the vowel
 * postures it lies closest to, so "aaah", "eeee", "oooo" and every glide between them shape the
 * mouth as they are said. Hisses: the spectrum's balance picks s, ʃ or f. Silence returns the mouth
 * to rest at once, so the head starts and stops with the voice.
 */
import { REST, postureOf, type Artic } from "./postures.ts";

// mean of men's and women's formants (Peterson & Barney), Hz
const VOWELS: [string, number, number][] = [
  ["i", 290, 2540], ["ɪ", 410, 2235], ["e", 430, 2200], ["ɛ", 570, 2085], ["æ", 760, 1885],
  ["ʌ", 700, 1295], ["ɑ", 790, 1155], ["ɔ", 580, 880], ["o", 470, 860], ["ʊ", 455, 1090],
  ["u", 335, 910], ["ə", 495, 1495],
];

export type Heard = { kind: "silence" | "vowel" | "hiss"; label: string; f1: number; f2: number; posture: Artic | null };

export class VoiceShaper {
  private floor = 0.003;
  private on = false;
  private f1 = 500;
  private f2 = 1500;
  private mu1 = Math.log(520);
  private mu2 = Math.log(1600);
  private hold = 0;
  private buf = new Float64Array(512);

  /** td: time-domain samples (latest at the end), fd: dB spectrum, sr: sample rate, dt: seconds since last frame */
  hear(td: Float32Array, fd: Float32Array, sr: number, rms: number, voiced: boolean, dt: number): Heard {
    // adaptive noise floor (falls fast, rises slowly) and a gate with hysteresis
    this.floor = Math.max(0.0005, this.floor + (rms - this.floor) * Math.min(1, dt / (rms < this.floor ? 0.3 : 8)));
    const openAt = Math.max(0.006, Math.min(0.03, this.floor * 3)), closeAt = Math.max(0.004, Math.min(0.02, this.floor * 1.8));
    if (rms > openAt) { this.on = true; this.hold = 0.06; }
    else if (rms < closeAt) { this.hold -= dt; if (this.hold <= 0) this.on = false; }
    if (!this.on) return { kind: "silence", label: "", f1: 0, f2: 0, posture: null };

    // band balance: hiss = energy above 3 kHz dominating the low band
    const bin = sr / ((fd.length) * 2);
    const band = (a: number, b: number) => {
      let e = 0;
      for (let i = Math.max(1, Math.floor(a / bin)); i < Math.min(fd.length, Math.ceil(b / bin)); i++) e += Math.pow(10, fd[i] / 10);
      return e;
    };
    const lo = band(80, 1000), mid = band(1000, 3000), hi = band(3000, 7000), vhi = band(7000, 11000);
    if (hi + vhi > 1.5 * lo && (!voiced || hi + vhi > 4 * lo)) {
      // spectral centroid of the hiss: s is high (6-8 kHz), ʃ lower (3-4.5 kHz), f flat and weak
      let num = 0, den = 0;
      for (let i = Math.floor(1500 / bin); i < Math.min(fd.length, Math.ceil(11000 / bin)); i++) {
        const p = Math.pow(10, fd[i] / 10);
        num += p * i * bin;
        den += p;
      }
      const c = den > 0 ? num / den : 0;
      const label = mid > 1.5 * (hi + vhi) ? "f" : c > 5000 ? "s" : "ʃ";
      return { kind: "hiss", label, f1: 0, f2: 0, posture: postureOf(label) };
    }

    // vowel: formants from LPC
    const fm = this.formants(td, sr);
    if (fm) {
      // speaker normalisation: a voice's average vowel is mapped onto the average of the table, so
      // higher (child, female) and lower voices land on the same vowels; slow, and limited to ±25%
      const k0 = Math.min(1, dt / 4);
      this.mu1 += (Math.log(fm[0]) - this.mu1) * k0;
      this.mu2 += (Math.log(fm[1]) - this.mu2) * k0;
      const s1 = Math.max(-0.22, Math.min(0.22, this.mu1 - Math.log(520)));
      const s2 = Math.max(-0.22, Math.min(0.22, this.mu2 - Math.log(1600)));
      const k = 1 - Math.exp(-dt / 0.03);
      this.f1 += (fm[0] * Math.exp(-s1) - this.f1) * k;
      this.f2 += (fm[1] * Math.exp(-s2) - this.f2) * k;
    }
    const mix: Artic = {};
    let wsum = 0, best = "ə", bw = 0;
    for (const [v, a, b] of VOWELS) {
      const p = postureOf(v);
      if (!p) continue;
      const d1 = Math.log(this.f1 / a), d2 = Math.log(this.f2 / b);
      const w = Math.exp(-(d1 * d1 + 0.6 * d2 * d2) / (2 * 0.16 * 0.16));
      if (w > bw) { bw = w; best = v; }
      wsum += w;
      for (const key in p) mix[key] = (mix[key] ?? 0) + w * p[key];
    }
    if (wsum < 1e-6) return { kind: "vowel", label: best, f1: this.f1, f2: this.f2, posture: postureOf(best) };
    for (const key in mix) mix[key] /= wsum;
    return { kind: "vowel", label: best, f1: this.f1, f2: this.f2, posture: mix };
  }

  /** F1, F2 by LPC (order 12 at ~12 kHz) on the last ~32 ms */
  private formants(td: Float32Array, sr: number): [number, number] | null {
    const D = Math.max(1, Math.round(sr / 11500));
    const fs = sr / D;
    const n = Math.min(this.buf.length, Math.floor(td.length / D));
    const x = this.buf;
    const start = td.length - n * D;
    let prev = 0;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = 0; j < D; j++) s += td[start + i * D + j];
      s /= D;
      const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
      x[i] = (s - 0.97 * prev) * w;
      prev = s;
    }
    const p = 12;
    const r = new Float64Array(p + 1);
    for (let k = 0; k <= p; k++) {
      let s = 0;
      for (let i = k; i < n; i++) s += x[i] * x[i - k];
      r[k] = s;
    }
    if (r[0] <= 1e-9) return null;
    r[0] *= 1.0001;
    // Levinson-Durbin
    const a = new Float64Array(p + 1);
    const tmp = new Float64Array(p + 1);
    a[0] = 1;
    let e = r[0];
    for (let i = 1; i <= p; i++) {
      let acc = r[i];
      for (let j = 1; j < i; j++) acc += a[j] * r[i - j];
      const k = -acc / e;
      tmp.set(a);
      for (let j = 1; j < i; j++) a[j] = tmp[j] + k * tmp[i - j];
      a[i] = k;
      e *= 1 - k * k;
      if (e <= 0) return null;
    }
    // spectral envelope 150..3500 Hz, peaks
    const peaks: number[] = [];
    let y0 = 0, y1 = 0;
    const step = 15;
    for (let f = 150; f <= 3500; f += step) {
      const w = (2 * Math.PI * f) / fs;
      let re = 0, im = 0;
      for (let j = 0; j <= p; j++) { re += a[j] * Math.cos(w * j); im -= a[j] * Math.sin(w * j); }
      const y = -Math.log(re * re + im * im);
      if (f >= 150 + 2 * step && y1 > y0 && y1 >= y) peaks.push(f - step);
      y0 = y1;
      y1 = y;
    }
    const F1 = peaks.find((f) => f >= 220 && f <= 1000);
    if (F1 === undefined) return null;
    const F2 = peaks.find((f) => f > F1 + 250 && f >= 650 && f <= 3000);
    if (F2 === undefined) return null;
    return [F1, F2];
  }
}

export { REST };
