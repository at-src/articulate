/**
 * Synchronised scope panels (one time axis shared by all): spectrogram, microphone (+ sounds),
 * pitch, and one panel per articulator. Live: a rolling 4 s window ending now. After a try: the
 * whole take, frozen and zoomed to the speech, with the target overlaid and a clickable cursor.
 */
import { useEffect, useRef } from "react";
import type { LiveSource } from "./live.ts";
import type { ArticFrame } from "./api.ts";

export interface Trace {
  t: number[];
  v: Record<Lane, number[]>;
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
  { key: "tip", label: "Tongue tip", lo: "back", hi: "teeth" },
  { key: "body", label: "Tongue body", lo: "low", hi: "high" },
  { key: "jaw", label: "Jaw opening", lo: "closed", hi: "open" },
  { key: "lips", label: "Lip rounding", lo: "spread", hi: "round" },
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

export interface ScopeData {
  live: LiveSource | null;
  recorded?: LiveSource | null;
  you?: { trace: Trace; phones: PhoneBox[]; duration: number } | null;
  target?: { trace: Trace; phones: PhoneBox[]; duration: number } | null;
  /** faint: the inversion model's own estimate for your take */
  inv?: Trace | null;
  cursor?: () => number | null;
  onSeek?: (t: number) => void;
  selected?: number | null;
}

const C = { bg: "#0c1520", frame: "#3a4a5a", tick: "#c8d2dc", grid: "rgba(120,140,160,0.12)", you: "#ffb340", target: "#5be381", wave: "#8fe3b0", pitch: "#4fb6f2", bad: "#ff5d40", cursor: "#ffffff" };
const WINDOW = 4;
const FONT = "12px 'DejaVu Sans', Verdana, 'Segoe UI', sans-serif";

function windowOf(p: ScopeData): { t0: number; t1: number; live: boolean } {
  if (p.live) {
    const t1 = Math.max(WINDOW, p.live.now);
    return { t0: t1 - WINDOW, t1, live: true };
  }
  const ph = [...(p.you?.phones ?? []), ...(p.target?.phones ?? [])];
  if (ph.length) {
    let t0 = Math.max(0, Math.min(...ph.map((q) => q.start)) - 0.25);
    let t1 = Math.max(...ph.map((q) => q.end)) + 0.25;
    if (t1 - t0 < 0.8) {
      const m = (t0 + t1) / 2;
      t0 = Math.max(0, m - 0.4);
      t1 = t0 + 0.8;
    }
    return { t0, t1, live: false };
  }
  return { t0: 0, t1: Math.max(p.you?.duration ?? 0, p.target?.duration ?? 0, p.recorded?.now ?? 0, 1), live: false };
}

type Kind = "spec" | "wave" | "pitch" | Lane;

export function Panel(props: { kind: Kind; title: string; data: ScopeData; className?: string; ylabel?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const dataRef = useRef(props.data);
  dataRef.current = props.data;
  const kindRef = useRef(props.kind);
  kindRef.current = props.kind;

  useEffect(() => {
    const cv = ref.current!;
    const ctx = cv.getContext("2d")!;
    let raf = 0;
    let win = { t0: 0, t1: 1, live: true };
    const L = 46, R = 10, T = 4, B = 34;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const p = dataRef.current;
      const kind = kindRef.current;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = cv.clientWidth, H = cv.clientHeight;
      if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
        cv.width = Math.round(W * dpr);
        cv.height = Math.round(H * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      win = windowOf(p);
      const { t0, t1 } = win;
      const pw = W - L - R, ph = H - T - B;
      const X = (t: number) => L + ((t - t0) / (t1 - t0)) * pw;
      ctx.fillStyle = C.bg;
      ctx.fillRect(L, T, pw, ph);
      ctx.save();
      ctx.beginPath();
      ctx.rect(L, T, pw, ph);
      ctx.clip();

      const audio = p.live ?? p.recorded ?? null;
      const r = audio?.rec;
      let i0 = 0;
      const n = r?.t.length ?? 0;
      if (r) while (i0 < n - 1 && r.t[i0] < t0) i0++;

      if (kind === "spec" && audio && n > 1) {
        const xa = X(r!.t[i0]), xb = X(r!.t[n - 1]);
        ctx.imageSmoothingEnabled = true;
        if (xb > xa) ctx.drawImage(audio.spec, i0, 0, n - i0, audio.spec.height, xa, T, xb - xa, ph);
      }
      if (kind === "wave") {
        if (audio && n > 1) {
          let m = 0.02;
          for (let i = i0; i < n; i++) m = Math.max(m, -r!.lo[i], r!.hi[i]);
          ctx.strokeStyle = C.wave;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          for (let i = i0; i < n; i++) {
            const x = X(r!.t[i]);
            ctx.moveTo(x, T + ph / 2 - (r!.hi[i] / m) * ph * 0.46);
            ctx.lineTo(x, T + ph / 2 - (r!.lo[i] / m) * ph * 0.46 + 0.5);
          }
          ctx.stroke();
        }
        // sounds along the bottom edge
        const lane = (boxes: PhoneBox[], y: number, h: number, color: string, k0 = -1) => {
          boxes.forEach((q, k) => {
            if (q.end < t0 || q.start > t1) return;
            const xa = X(q.start), xb = Math.max(xa + 14, X(q.end));
            const bad = q.status && q.status !== "good";
            ctx.fillStyle = bad ? "rgba(255,93,64,0.25)" : "rgba(12,21,32,0.85)";
            ctx.fillRect(xa, y, xb - xa - 1, h);
            ctx.strokeStyle = k === k0 ? C.cursor : bad ? C.bad : color;
            ctx.lineWidth = k === k0 ? 2 : 1;
            ctx.strokeRect(xa + 0.5, y + 0.5, xb - xa - 2, h - 1);
            ctx.fillStyle = bad ? C.bad : color;
            ctx.font = "bold 12px ui-monospace, Consolas, monospace";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(q.p, (xa + xb) / 2, y + h / 2 + 1);
            ctx.textAlign = "left";
          });
        };
        const bh = Math.min(20, ph * 0.22);
        if (p.live) lane(p.live.phones, T + ph - bh - 2, bh, C.you);
        else {
          if (p.target) lane(p.target.phones, T + 2, bh, C.target, p.selected ?? -1);
          if (p.you) lane(p.you.phones, T + ph - bh - 2, bh, C.you, p.selected ?? -1);
        }
      }
      if (kind === "pitch" && audio && n > 1) {
        for (let i = i0; i < n; i++) {
          if (!r!.pitch[i]) continue;
          ctx.fillStyle = "rgba(79,182,242,0.13)";
          ctx.fillRect(X(r!.t[i]) - 1, T, 2.5, ph);
        }
        ctx.strokeStyle = C.pitch;
        ctx.lineWidth = 2;
        ctx.beginPath();
        let pen = false;
        for (let i = i0; i < n; i++) {
          const f = r!.pitch[i];
          if (!f) {
            pen = false;
            continue;
          }
          const y = T + ph - ((Math.min(350, Math.max(70, f)) - 70) / 280) * ph;
          if (pen) ctx.lineTo(X(r!.t[i]), y);
          else ctx.moveTo(X(r!.t[i]), y);
          pen = true;
        }
        ctx.stroke();
      }
      if (kind === "tip" || kind === "body" || kind === "jaw" || kind === "lips") {
        const line = (tr: Trace, color: string, dashed: boolean, faint = false) => {
          ctx.strokeStyle = color;
          ctx.globalAlpha = faint ? 0.35 : 1;
          ctx.lineWidth = faint ? 1 : dashed ? 1.8 : 2.4;
          ctx.setLineDash(dashed ? [6, 4] : []);
          ctx.beginPath();
          let pen = false;
          for (let i = 0; i < tr.t.length; i++) {
            const t = tr.t[i];
            if (t < t0 - 0.05 || t > t1 + 0.05) {
              pen = false;
              continue;
            }
            const y = T + ph - 4 - tr.v[kind][i] * (ph - 8);
            if (pen) ctx.lineTo(X(t), y);
            else ctx.moveTo(X(t), y);
            pen = true;
          }
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        };
        if (p.live) {
          const fr = p.live.articFrames.filter((x) => x.t >= t0 - 0.1);
          if (fr.length) line(traceOf(fr), C.you, false);
        } else {
          if (p.inv) line(p.inv, C.you, false, true);
          if (p.target) line(p.target.trace, C.target, !!p.you);
          if (p.you) line(p.you.trace, C.you, false);
        }
      }
      // vertical grid
      const span = t1 - t0;
      const maxTicks = Math.max(2, Math.floor(pw / 46));
      const step = [0.05, 0.1, 0.25, 0.5, 1, 2].find((s) => span / s <= maxTicks) ?? 2;
      ctx.strokeStyle = C.grid;
      ctx.lineWidth = 1;
      for (let s = Math.ceil(t0 / step) * step; s <= t1 + 1e-6; s += step) {
        const x = Math.round(X(s)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, T);
        ctx.lineTo(x, T + ph);
        ctx.stroke();
      }
      // cursor
      const c = p.live ? p.live.time : p.cursor?.() ?? null;
      if (c != null && c >= t0 && c <= t1 && !p.live) {
        ctx.strokeStyle = C.cursor;
        ctx.globalAlpha = 0.8;
        ctx.beginPath();
        ctx.moveTo(X(c) + 0.5, T);
        ctx.lineTo(X(c) + 0.5, T + ph);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      ctx.restore();
      // frame + ticks (matplotlib style)
      ctx.strokeStyle = C.frame;
      ctx.strokeRect(L + 0.5, T + 0.5, pw - 1, ph - 1);
      ctx.fillStyle = C.tick;
      ctx.font = FONT;
      ctx.textBaseline = "top";
      ctx.textAlign = "center";
      for (let s = Math.ceil(t0 / step) * step; s <= t1 + 1e-6; s += step) {
        const x = X(s);
        ctx.fillRect(x, T + ph, 1, 4);
        const label = win.live ? (Math.round((s - t1) / step) * step).toFixed(1) : s.toFixed(step < 0.1 ? 2 : step < 1 ? (step === 0.25 ? 2 : 1) : 0);
        ctx.fillText(label === "-0.0" ? "0.0" : label, x, T + ph + 6);
      }
      ctx.fillText("seconds", L + pw / 2, T + ph + 20);
      ctx.textAlign = "left";
      // y label
      const yl = kind === "spec" ? "Hz" : kind === "pitch" ? "Hz" : kind === "wave" ? "" : LANES.find((l) => l.key === kind);
      ctx.save();
      ctx.translate(14, T + ph / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = "center";
      ctx.fillStyle = "#9fb0c0";
      ctx.fillText(typeof yl === "string" ? (kind === "spec" ? "freq" : yl) : `${yl!.lo} → ${yl!.hi}`, 0, 0);
      ctx.restore();
      if (kind === "spec") {
        ctx.fillStyle = "#9fb0c0";
        ctx.textAlign = "right";
        ctx.textBaseline = "top";
        ctx.fillText("8k", L - 4, T);
        ctx.textBaseline = "bottom";
        ctx.fillText("0", L - 4, T + ph);
        ctx.textAlign = "left";
      }
    };
    raf = requestAnimationFrame(draw);
    const click = (e: MouseEvent) => {
      const p = dataRef.current;
      if (p.live || !p.onSeek) return;
      const r = cv.getBoundingClientRect();
      const u = (e.clientX - r.left - L) / (r.width - L - R);
      if (u >= 0 && u <= 1) p.onSeek(win.t0 + u * (win.t1 - win.t0));
    };
    cv.addEventListener("click", click);
    return () => {
      cancelAnimationFrame(raf);
      cv.removeEventListener("click", click);
    };
  }, []);

  return (
    <figure className={`ar-panel ${props.className ?? ""}`}>
      <figcaption>{props.title}</figcaption>
      <canvas ref={ref} />
    </figure>
  );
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
