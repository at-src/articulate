/**
 * Synchronised scopes on one time axis: spectrogram, waveform, pitch, four articulator traces and a
 * phone lane. Live: a rolling 4 s window ending now. After a try: the whole take, frozen, with the
 * target's articulation overlaid (time-warped sound by sound onto your take) and a clickable cursor.
 */
import { useEffect, useRef } from "react";
import type { LiveSource } from "./live.ts";
import type { ArticFrame } from "./api.ts";

export interface Trace {
  t: number[]; // seconds on the axis
  v: Record<Lane, number[]>; // 0..1
}
export type Lane = "tip" | "body" | "jaw" | "lips";
export interface PhoneBox {
  p: string;
  start: number;
  end: number;
  status?: "good" | "close" | "off";
  target?: string;
}

export const LANES: { key: Lane; label: string; lo: string; hi: string }[] = [
  { key: "tip", label: "tongue tip", lo: "back", hi: "teeth" },
  { key: "body", label: "tongue body", lo: "low", hi: "high" },
  { key: "jaw", label: "jaw", lo: "closed", hi: "open" },
  { key: "lips", label: "lips", lo: "spread", hi: "round" },
];

const clamp = (x: number) => Math.max(0, Math.min(1, x));
export function lanesOf(f: Record<string, number>): Record<Lane, number> {
  return {
    tip: clamp((f.ttX - 5.2) / 2.2),
    body: clamp((f.tbY - 6.2) / 2.2),
    jaw: clamp((f.jaw - 0.2) / 1.6),
    lips: clamp(1 - (f.lipWidth - 0.1) / 0.8),
  };
}
export function traceOf(frames: { t: number; f: ArticFrame | Record<string, number> }[]): Trace {
  const tr: Trace = { t: [], v: { tip: [], body: [], jaw: [], lips: [] } };
  for (const { t, f } of frames) {
    const l = lanesOf(f as Record<string, number>);
    tr.t.push(t);
    for (const k of Object.keys(l) as Lane[]) tr.v[k].push(l[k]);
  }
  return tr;
}

const C = { bg: "#05090d", grid: "#10202c", axis: "#5f8ba0", you: "#ffb340", target: "#5be381", wave: "#8fe3b0", pitch: "#4fb6f2", bad: "#ff5d40", cursor: "#eef6f8" };
const WINDOW = 4;

export function Scopes(props: {
  live: LiveSource | null;
  /** frozen view: your analysed take */
  you?: { trace: Trace; phones: PhoneBox[]; duration: number } | null;
  /** target articulation already on your take's time axis (or on its own, before any try) */
  target?: { trace: Trace; phones: PhoneBox[]; duration: number } | null;
  /** the live source whose recorded audio scopes (spectrogram, wave, pitch) go with `you` */
  recorded?: LiveSource | null;
  cursor?: () => number | null;
  onSeek?: (t: number) => void;
  selected?: number | null;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const view = useRef({ t0: 0, t1: 1 }).current;
  const propsRef = useRef(props);
  propsRef.current = props;

  useEffect(() => {
    const cv = ref.current!;
    const ctx = cv.getContext("2d")!;
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const p = propsRef.current;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = cv.clientWidth, H = cv.clientHeight;
      if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
        cv.width = Math.round(W * dpr);
        cv.height = Math.round(H * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = C.bg;
      ctx.fillRect(0, 0, W, H);

      const audio = p.live ?? p.recorded ?? null;
      const liveMode = !!p.live;
      let t0: number, t1: number;
      if (liveMode) {
        t1 = Math.max(WINDOW, p.live!.now);
        t0 = t1 - WINDOW;
      } else {
        // zoom to where the speech is (your take's sounds and the warped target), with margin
        const ph = [...(p.you?.phones ?? []), ...(p.target?.phones ?? [])];
        if (ph.length) {
          t0 = Math.max(0, Math.min(...ph.map((q) => q.start)) - 0.25);
          t1 = Math.max(...ph.map((q) => q.end)) + 0.25;
          if (t1 - t0 < 0.8) {
            const m = (t0 + t1) / 2;
            t0 = Math.max(0, m - 0.4);
            t1 = t0 + 0.8;
          }
        } else {
          t0 = 0;
          t1 = Math.max(p.you?.duration ?? 0, p.target?.duration ?? 0, audio?.now ?? 0, 1);
        }
      }
      view.t0 = t0;
      view.t1 = t1;
      const L = 92, R = 10;
      const pw = W - L - R;
      const X = (t: number) => L + ((t - t0) / (t1 - t0)) * pw;

      // rows
      const rows = [
        { id: "spec", h: 0.2, title: "Spectrogram · 0–8 kHz" },
        { id: "wave", h: 0.1, title: "Microphone" },
        { id: "pitch", h: 0.1, title: "Pitch · voicing" },
        ...LANES.map((l) => ({ id: l.key, h: 0.105, title: l.label })),
        { id: "phones", h: 0.1, title: "Sounds" },
      ];
      const top = 6, bottom = 20, gap = 5;
      const avail = H - top - bottom - gap * (rows.length - 1);
      let y = top;
      const box: Record<string, { y: number; h: number }> = {};
      for (const r of rows) {
        const h = r.h * avail / rows.reduce((s, q) => s + q.h, 0);
        box[r.id] = { y, h };
        ctx.fillStyle = "#03070a";
        ctx.fillRect(L, y, pw, h);
        ctx.strokeStyle = C.grid;
        ctx.strokeRect(L + 0.5, y + 0.5, pw - 1, h - 1);
        ctx.fillStyle = C.axis;
        ctx.font = "11px ui-monospace, 'JetBrains Mono', Consolas, monospace";
        ctx.textBaseline = "middle";
        ctx.fillText(r.title, 6, y + h / 2, L - 10);
        y += h + gap;
      }
      // vertical grid + seconds axis
      const span = t1 - t0;
      const step = span > 6 ? 1 : span > 2.5 ? 0.5 : span > 1.2 ? 0.25 : 0.1;
      ctx.textBaseline = "top";
      for (let s = Math.ceil(t0 / step) * step; s <= t1 + 1e-6; s += step) {
        const x = X(s);
        ctx.strokeStyle = C.grid;
        ctx.beginPath();
        ctx.moveTo(x + 0.5, top);
        ctx.lineTo(x + 0.5, H - bottom);
        ctx.stroke();
        ctx.fillStyle = C.axis;
        const label = liveMode ? (s - t1).toFixed(1) : s.toFixed(step < 0.25 ? 1 : 2);
        if (x < W - 70) ctx.fillText(label, x - 8, H - bottom + 4);
      }
      ctx.fillText("s", W - 16, H - bottom + 4);

      // audio scopes
      if (audio && audio.rec.t.length > 1) {
        const r = audio.rec;
        const n = r.t.length;
        let i0 = 0;
        while (i0 < n - 1 && r.t[i0] < t0) i0++;
        const b = box.spec;
        const xa = X(r.t[i0]), xb = X(r.t[n - 1]);
        if (xb > xa) {
          ctx.imageSmoothingEnabled = true;
          ctx.drawImage(audio.spec, i0, 0, n - i0, audio.spec.height, xa, b.y + 1, xb - xa, b.h - 2);
        }
        const wv = box.wave;
        ctx.strokeStyle = C.wave;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let i = i0; i < n; i++) {
          const x = X(r.t[i]);
          ctx.moveTo(x, wv.y + wv.h / 2 - r.hi[i] * wv.h * 0.9);
          ctx.lineTo(x, wv.y + wv.h / 2 - r.lo[i] * wv.h * 0.9);
        }
        ctx.stroke();
        const pb = box.pitch;
        for (let i = i0; i < n; i++) {
          if (!r.pitch[i]) continue;
          const x = X(r.t[i]);
          ctx.fillStyle = "rgba(79,182,242,0.18)";
          ctx.fillRect(x - 1, pb.y + 1, 2.5, pb.h - 2);
        }
        ctx.strokeStyle = C.pitch;
        ctx.lineWidth = 2;
        ctx.beginPath();
        let pen = false;
        for (let i = i0; i < n; i++) {
          const f = r.pitch[i];
          if (!f) {
            pen = false;
            continue;
          }
          const yy = pb.y + pb.h - ((Math.min(320, Math.max(70, f)) - 70) / 250) * pb.h;
          if (pen) ctx.lineTo(X(r.t[i]), yy);
          else ctx.moveTo(X(r.t[i]), yy);
          pen = true;
        }
        ctx.stroke();
      }

      // articulator traces
      const drawTrace = (tr: Trace, color: string, dashed: boolean) => {
        for (const l of LANES) {
          const b = box[l.key];
          ctx.strokeStyle = color;
          ctx.lineWidth = dashed ? 1.6 : 2.2;
          ctx.setLineDash(dashed ? [5, 4] : []);
          ctx.beginPath();
          let pen = false;
          for (let i = 0; i < tr.t.length; i++) {
            const t = tr.t[i];
            if (t < t0 - 0.05 || t > t1 + 0.05) {
              pen = false;
              continue;
            }
            const yy = b.y + b.h - 3 - tr.v[l.key][i] * (b.h - 6);
            if (pen) ctx.lineTo(X(t), yy);
            else ctx.moveTo(X(t), yy);
            pen = true;
          }
          ctx.stroke();
          ctx.setLineDash([]);
        }
      };
      if (liveMode) {
        const fr = p.live!.articFrames;
        if (fr.length) drawTrace(traceOf(fr.filter((x) => x.t >= t0 - 0.1)), C.you, false);
      } else {
        if (p.target) drawTrace(p.target.trace, C.target, !!p.you);
        if (p.you) drawTrace(p.you.trace, C.you, false);
      }
      for (const l of LANES) {
        const b = box[l.key];
        ctx.fillStyle = "#3d6578";
        ctx.font = "9px ui-monospace, Consolas, monospace";
        ctx.textBaseline = "top";
        ctx.fillText(l.hi, L + pw - 34, b.y + 2);
        ctx.textBaseline = "bottom";
        ctx.fillText(l.lo, L + pw - 34, b.y + b.h - 1);
      }

      // phone lane
      const pl = box.phones;
      const lane = (ph: PhoneBox[], yy: number, h: number, color: string, k0 = -1) => {
        ph.forEach((q, k) => {
          if (q.end < t0 || q.start > t1) return;
          const xa = Math.max(L, X(q.start)), xb = Math.min(L + pw, X(Math.max(q.end, q.start + 0.04)));
          const bad = q.status && q.status !== "good";
          ctx.fillStyle = bad ? "rgba(255,93,64,0.22)" : "rgba(255,255,255,0.04)";
          ctx.fillRect(xa, yy, xb - xa, h);
          ctx.strokeStyle = k === k0 ? C.cursor : bad ? C.bad : color;
          ctx.lineWidth = k === k0 ? 2 : 1;
          ctx.strokeRect(xa + 0.5, yy + 0.5, xb - xa - 1, h - 1);
          ctx.fillStyle = bad ? C.bad : color;
          ctx.font = "13px ui-monospace, 'JetBrains Mono', Consolas, monospace";
          ctx.textBaseline = "middle";
          ctx.textAlign = "center";
          ctx.fillText(q.p, (xa + xb) / 2, yy + h / 2, xb - xa);
          ctx.textAlign = "left";
        });
      };
      if (liveMode) lane(p.live!.phones, pl.y + 2, pl.h - 4, C.you);
      else {
        if (p.target) lane(p.target.phones, pl.y + 2, (pl.h - 6) / 2, C.target, p.selected ?? -1);
        if (p.you) lane(p.you.phones, pl.y + pl.h / 2 + 1, (pl.h - 6) / 2, C.you, p.selected ?? -1);
      }

      // cursor
      const c = liveMode ? p.live!.time : p.cursor?.() ?? null;
      if (c != null && c >= t0 && c <= t1) {
        const x = X(c);
        ctx.strokeStyle = C.cursor;
        ctx.globalAlpha = 0.7;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x + 0.5, top);
        ctx.lineTo(x + 0.5, H - bottom);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    };
    raf = requestAnimationFrame(draw);
    const click = (e: MouseEvent) => {
      const p = propsRef.current;
      if (p.live || !p.onSeek) return;
      const r = cv.getBoundingClientRect();
      const L = 92, R = 10;
      const u = (e.clientX - r.left - L) / (r.width - L - R);
      if (u >= 0 && u <= 1) p.onSeek(view.t0 + u * (view.t1 - view.t0));
    };
    cv.addEventListener("click", click);
    return () => {
      cancelAnimationFrame(raf);
      cv.removeEventListener("click", click);
    };
  }, []);

  return <canvas ref={ref} className="ar-scopes-canvas" aria-label="Synchronised scopes: spectrogram, microphone, pitch, articulation, sounds" />;
}

/** piecewise-linear map from target time to your time, through matched sound midpoints */
export function warp(anchors: [number, number][]): (t: number) => number {
  const a = anchors.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y)).sort((p, q) => p[0] - q[0]);
  if (!a.length) return (t) => t;
  return (t) => {
    if (t <= a[0][0]) return a[0][1] + (t - a[0][0]);
    for (let i = 1; i < a.length; i++) {
      if (t <= a[i][0]) {
        const [x0, y0] = a[i - 1], [x1, y1] = a[i];
        return x1 > x0 ? y0 + ((t - x0) / (x1 - x0)) * (y1 - y0) : y0;
      }
    }
    const [xl, yl] = a[a.length - 1];
    return yl + (t - xl);
  };
}
