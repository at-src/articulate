/**
 * Articulate: speak, and see how the sound was made inside the mouth, next to how it should be made.
 *
 * One flow: 1) choose what to say (speak it, type it, pick one, or use a native recording);
 * 2) press the mic: your head moves live, your words appear, the meters follow your voice, and the
 * target head acts out the correct pronunciation beside you; 3) stop: every sound is scored and the
 * first wrong one is frozen on both heads with the physical fix.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnatomyView3D, type HeadFeed } from "../ui/components/AnatomyView3D.tsx";
import { getModel } from "../ui/useModel.ts";
import { mouthWords } from "../ui/mouthWords.ts";
import { V } from "../ui/colors.ts";
import type { ViewFlags } from "../ui/render/anatomy.ts";
import { Clip, sound, type HeadSource, type PhoneMark } from "./clip.ts";
import { LiveSource, prewarmAudio } from "./live.ts";
import { loadPostures, simulate } from "./postures.ts";
import { Panel, LANES, lanesOf, traceOf, warp, type PhoneBox, type Trace, type ScopeData } from "./Scopes.tsx";
import { listen } from "./speech.ts";
import * as api from "./api.ts";
import "./articulate.css";

type Mode = "practice" | "free";
type CoachLang = "en" | "hi";
const VIEW: ViewFlags = { pressure: true, particles: true, grid: false, calipers: false };
/** once per take both heads turn ~35° and back (3 s), so the view shows it is a 3D model */
let turnFrom = 0;
const TURN_S = 3;
function turnAngle(): number {
  const t = (performance.now() - turnFrom) / 1000;
  if (!turnFrom || t < 0 || t > TURN_S) return 0;
  return 0.6 * Math.sin((Math.PI * t) / TURN_S) ** 2;
}

const LANGS: { id: string; label: string }[] = [
  { id: "en-us", label: "English (US)" },
  { id: "hi", label: "हिन्दी Hindi" },
  { id: "ta", label: "தமிழ் Tamil" },
  { id: "te", label: "తెలుగు Telugu" },
  { id: "bn", label: "বাংলা Bengali" },
  { id: "mr", label: "मराठी Marathi" },
  { id: "fr", label: "Français" },
];

const REST = { jaw: 0.5, tbX: 4.6, tbY: 7.2, ttX: 6.6, ttY: 8.6, ttCurl: 0, root: 0, lipAp: 0.15, lipProt: 0, lipWidth: 0.5, labiodental: 0, velum: 0, larynx: 0, epilarynx: 0, ventricular: 0, lateral: 0, dorsum: 0 };
const IDLE: HeadSource = { body: { female: 0, child: 0 }, sampleRate: 48000, epoch: 0, artic: () => REST as never, tele: () => null, phoneAt: () => null };

// ---------------------------------------------------------------- microphone
function useRecorder(maxSec = 8) {
  const [recording, setRecording] = useState(false);
  const rec = useRef<{ mr: MediaRecorder; timer: number } | null>(null);
  const stop = useCallback(() => {
    const r = rec.current;
    if (r && r.mr.state !== "inactive") r.mr.stop();
  }, []);
  const start = useCallback(
    async (onStart?: (s: MediaStream) => void): Promise<Blob> => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      const mr = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      return new Promise<Blob>((resolve) => {
        mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
        mr.onstart = () => onStart?.(stream);
        mr.onstop = () => {
          clearTimeout(rec.current?.timer);
          stream.getTracks().forEach((t) => t.stop());
          rec.current = null;
          setRecording(false);
          resolve(new Blob(chunks, { type: mr.mimeType || "audio/webm" }));
        };
        rec.current = { mr, timer: window.setTimeout(stop, maxSec * 1000) };
        mr.start(250);
        setRecording(true);
      });
    },
    [maxSec, stop],
  );
  return { recording, start, stop };
}

/** re-render every animation frame while mounted (meters, live text) */
function useFrame() {
  const [, set] = useState(0);
  useEffect(() => {
    let id = 0;
    const loop = () => {
      set((n) => (n + 1) % 1e6);
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
  }, []);
}

// ---------------------------------------------------------------- one head
function Head(props: { src: HeadSource; title: string; sub: string; color: string; facing: 1 | -1; badge?: string; note?: string; turn?: () => number }) {
  const { src } = props;
  const feed = useMemo<HeadFeed>(() => {
    const model = getModel(src.body, src.sampleRate);
    return { model, view: VIEW, maxDpr: 1.5, facing: props.facing, pose: "side", turn: props.turn, frame: () => ({ tele: src.tele(), artic: src.artic(), epoch: src.epoch }) };
  }, [src, props.facing, props.turn]);
  const overlay = useMemo(
    () =>
      mouthWords(() => {
        const p = src.phoneAt();
        return p ? { key: p, text: `/${p.p}/` } : null;
      }, props.color, props.facing),
    [src, props.color, props.facing],
  );
  return (
    <section className="ar-head" style={{ "--accent": props.color } as React.CSSProperties}>
      {props.title ? (
        <header>
          <span className="ar-head-title">{props.title}</span>
          <span className="ar-head-sub">{props.sub}</span>
          {props.badge && <span className="ar-badge">{props.badge}</span>}
        </header>
      ) : (
        props.badge && <span className="ar-badge floating">{props.badge}</span>
      )}
      <div className="ar-head-view">
        <AnatomyView3D feed={feed} readouts={false} overlay={overlay} />
        {props.note && <div className="ar-head-note">{props.note}</div>}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- page
export function ArticulatePage() {
  const [mode, setMode] = useState<Mode>("practice");
  const [lang, setLang] = useState("en-us");
  const [coach, setCoach] = useState<CoachLang>("en");
  const [word, setWord] = useState("");
  const [target, setTarget] = useState<api.Target | null>(null);
  const [targetClip, setTargetClip] = useState<Clip | null>(null);
  const [you, setYou] = useState<api.Analysis | null>(null);
  const [youClip, setYouClip] = useState<Clip | null>(null);
  const [liveSrc, setLiveSrc] = useState<LiveSource | null>(null);
  const [soundOn, setSoundOn] = useState(true);
  const [targetLit, setTargetLit] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [speed, setSpeed] = useState(1);
  const [history, setHistory] = useState<number[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [health, setHealth] = useState<api.Health | null>(null);
  const [lastLive, setLastLive] = useState<LiveSource | null>(null);
  const mic = useRecorder();
  const recFor = useRef<"word" | "attempt" | "reference" | "free" | "speak" | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // warm up audio on the first interaction (browsers only allow it after a gesture)
  useEffect(() => {
    void loadPostures();
    const warm = () => prewarmAudio();
    window.addEventListener("pointerdown", warm, { once: true });
    window.addEventListener("keydown", warm, { once: true });
    return () => {
      window.removeEventListener("pointerdown", warm);
      window.removeEventListener("keydown", warm);
    };
  }, []);

  useEffect(() => {
    let live = true;
    const poll = async () => {
      const h = await api.health();
      if (!live) return;
      setHealth(h);
      if (!h?.ready) setTimeout(poll, 3000);
    };
    void poll();
    return () => {
      live = false;
    };
  }, []);

  const say = useCallback((text: string, l: CoachLang) => {
    if (!sound.on || !("speechSynthesis" in window)) return;
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = l === "hi" ? "hi-IN" : "en-IN";
    u.rate = 0.95;
    speechSynthesis.speak(u);
  }, []);

  const clearAttempt = () => {
    youClip?.pause();
    setYou(null);
    setYouClip(null);
    setSelected(null);
  };

  const useVoiceTarget = async (t: api.VoiceTarget): Promise<Clip | null> => {
    await loadPostures();
    if (t.source === "voice" && t.audio && t.marks && t.duration) {
      const frames = simulate(t.marks, t.duration);
      const tt: api.Target = { ...t, artic: { rate: 100, frames }, detected: t.marks.map((m) => ({ ...m, conf: 1 })) as never };
      setTarget(tt);
      const c = Clip.fromFrames(t.audio, frames, 100, t.marks);
      setTargetClip(c);
      return c;
    }
    setTarget(t);
    if (t.render) {
      const marks = t.render.marks;
      const phones: PhoneMark[] = marks.map(([s0, p], i) => ({ p, start: s0, end: i + 1 < marks.length ? marks[i + 1][0] : s0 + 0.12 }));
      const c = await Clip.fromTele(t.render.wav, t.render.tele, phones);
      setTargetClip(c);
      return c;
    }
    setTargetClip(null);
    return null;
  };

  /** the right side lights up and shows how it should sound and be made, turning once */
  const showTarget = async (c: Clip | null) => {
    if (!c) return;
    setTargetLit(true);
    turnFrom = performance.now() + 300;
    await new Promise((res) => setTimeout(res, 250));
    await c.playThrough(1);
    setTargetLit(false);
  };

  const loadTarget = useCallback(async (text: string, l: string) => {
    setError("");
    setBusy("Preparing the target…");
    clearAttempt();
    setHistory([]);
    setMode("practice");
    try {
      const t = await api.voiceTarget(text, l);
      setWord(text);
      setLang(l);
      const c = await useVoiceTarget(t);
      setBusy("");
      void showTarget(c);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const useReference = async (blob: Blob) => {
    setBusy("Reading the native speaker's articulation…");
    clearAttempt();
    setHistory([]);
    setMode("practice");
    try {
      const r = await api.sendReference(blob, lang);
      setTarget({ ...r, text: "native recording", lang, source: "reference" });
      setTargetClip(Clip.fromFrames(r.audio, r.artic.frames, r.artic.rate, r.detected.map((d) => ({ p: d.p, start: d.start, end: d.end }))));
      setWord("");
    } catch (er) {
      setError(String((er as Error).message ?? er));
    } finally {
      setBusy("");
    }
  };

  /** pause both heads on phone k: the frozen side-by-side comparison */
  const freezeAt = (k: number, yc = youClip, tc = targetClip, an = you) => {
    const a = an?.aligned?.[k] ?? null;
    if (yc && a) {
      yc.pause();
      yc.seek((a.start + a.end) / 2);
    }
    if (tc && tc.phones.length) {
      tc.pause();
      const n = target?.tokens.length ?? tc.phones.length;
      const j = tc.phones.length === n ? k : Math.min(tc.phones.length - 1, Math.round((k / Math.max(1, n - 1)) * (tc.phones.length - 1)));
      const p = tc.phones[j];
      tc.seek(p.start + 0.6 * (p.end - p.start));
    }
    setSelected(k);
  };

  const record = async (what: "word" | "attempt" | "reference" | "free" | "speak") => {
    if (mic.recording) {
      mic.stop();
      return;
    }
    setError("");
    recFor.current = what;
    targetClip?.pause();
    youClip?.pause();
    let live: LiveSource | null = null;
    const goLive = what === "attempt" || what === "free" || what === "speak";
    let blob: Blob;
    let heardText = "";
    let stopSR: (() => void) | null = null;
    try {
      blob = await mic.start((stream) => {
        stopSR = listen(lang, (txt) => {
          heardText = txt;
          if (live) {
            live.transcript = txt;
            if (!live.browserText) live.useBrowserText();
          }
        });
        if (!goLive) return;
        {
              live = new LiveSource();
              setYouClip(null);
              setYou(null);
              setSelected(null);
              setLiveSrc(live);
              setLastLive(live);
              void live.start(stream, lang).catch(() => setError("Live view unavailable; the analysis still runs when you stop."));
              if (what === "attempt" && targetClip) {
                targetClip.seek(0);
                setTimeout(() => void targetClip.play(1), 250);
              }
        }
      });
      (stopSR as (() => void) | null)?.();
      (live as LiveSource | null)?.stop();
    } catch {
      setError("Microphone not available. Allow microphone access for this page.");
      recFor.current = null;
      return;
    }
    try {
      if (what === "speak") {
        setBusy("Analysing…");
        await new Promise((res) => setTimeout(res, 350));
        const typed = word.trim();
        const r = await api.sendSpeak(blob, lang, typed || heardText);
        await loadPostures();
        const y = r.you;
        y.inv = y.artic;
        y.artic = { rate: 100, frames: simulate(y.aligned.map((a) => ({ p: a.heard, start: a.start, end: a.end })), y.duration) };
        setYou(y);
        setYouClip(Clip.fromFrames(y.audio, y.artic.frames, y.artic.rate, y.aligned.map((a) => ({ p: a.heard ?? "·", start: a.start, end: a.end, status: a.status }))));
        setLiveSrc(null);
        setHistory((h) => [...h, y.score ?? 0]);
        setSelected(null);
        const c = await useVoiceTarget(r.target);
        setBusy("");
        await showTarget(c);
        const first = y.issues?.[0];
        if (first) setSelected(first.index);
      } else if (what === "word") {
        setBusy("Understanding what you want to learn…");
        await new Promise((res) => setTimeout(res, 400));
        const raw = heardText || (await api.transcribe(blob, lang)).text;
        const text = raw.replace(/[.,!?।"“”]/g, "").trim();
        if (!text) throw new Error("I did not catch a word. Try again or type it.");
        const m = text.match(/(?:\bword|\bsay|\bpronounce|\bname|\blearn|शब्द|नाम)\s+(?:is\s+|the\s+word\s+|to\s+say\s+)?(.+)$/i);
        let w = (m ? m[1] : text).trim();
        w = w.replace(/\s*(बोलना|कैसे|सिखाओ|बोलते|हैं|है|बोलें)+\s*$/u, "").trim() || text;
        if (w.split(/\s+/).length > 3) w = w.split(/\s+/).slice(-1)[0];
        await loadTarget(w, lang);
      } else if (what === "reference") {
        await useReference(blob);
      } else if (what === "free") {
        setBusy("Analysing…");
        const r = await api.sendExplore(blob, lang);
        await loadPostures();
        r.inv = r.artic;
        r.artic = { rate: 100, frames: simulate(r.detected, r.duration) };
        setYou(r);
        setYouClip(Clip.fromFrames(r.audio, r.artic.frames, r.artic.rate, r.detected.map((d) => ({ p: d.p, start: d.start, end: d.end }))));
        setLiveSrc(null);
      } else {
        if (!target) return;
        setBusy("Scoring every sound…");
        const r = await api.sendAttempt(blob, lang, target.tokens);
        await loadPostures();
        r.inv = r.artic;
        r.artic = { rate: 100, frames: simulate(r.aligned.map((a) => ({ p: a.heard, start: a.start, end: a.end })), r.duration) };
        setYou(r);
        const c = Clip.fromFrames(r.audio, r.artic.frames, r.artic.rate, r.aligned.map((a) => ({ p: a.heard ?? "·", start: a.start, end: a.end, status: a.status })));
        setYouClip(c);
        setLiveSrc(null);
        setHistory((h) => [...h, r.score ?? 0]);
        const first = r.issues?.[0];
        if (first) {
          freezeAt(first.index, c, targetClip, r);
          if (first.advice) say(first.advice[coach], coach);
        } else {
          setSelected(null);
          say(coach === "hi" ? "बहुत बढ़िया! सारी आवाज़ें सही निकलीं।" : "Excellent. Every sound came through.", coach);
        }
      }
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy("");
      recFor.current = null;
    }
  };

  const ready = !!health?.ready;
  const recording = mic.recording;
  const issue = selected != null ? you?.aligned?.[selected] : null;
  const score = you?.score;
  const youSrc: HeadSource = liveSrc ?? youClip ?? IDLE;
  const practice = mode === "practice";
  const micLabel = recording ? "■  Stop" : "●  Speak";
  const off = you?.offset ?? 0;

  // ---- frozen timeline data (your take, and the target warped onto it)
  const timeline = useMemo(() => {
    const yt = you
      ? {
          trace: traceOf(you.artic.frames.map((f, i) => ({ t: i / you.artic.rate + off, f }))),
          phones: (practice && you.aligned.length
            ? you.aligned.map((a) => ({ p: a.heard ?? "·", start: a.start + off, end: a.end + off, status: a.status, target: a.target }))
            : you.detected.map((d) => ({ p: d.p, start: d.start + off, end: d.end + off }))) as PhoneBox[],
          duration: you.duration + off,
        }
      : null;
    let tt: { trace: Trace; phones: PhoneBox[]; duration: number } | null = null;
    let toYou = (x: number) => x;
    let fromYou = (x: number) => x;
    if (target && practice) {
      let frames: { t: number; f: Record<string, number> }[] = [];
      let marks: PhoneBox[] = [];
      if (target.render) {
        const r = target.render;
        frames = r.frames.map((row, i) => ({ t: i / r.rate, f: Object.fromEntries(r.keys.map((k, j) => [k, row[j]])) }));
        marks = r.marks.map(([s, p], i) => ({ p, start: s, end: i + 1 < r.marks.length ? r.marks[i + 1][0] : s + 0.12 }));
      } else if (target.artic && target.detected) {
        frames = target.artic.frames.map((f, i) => ({ t: i / target.artic!.rate, f }));
        marks = target.detected.map((d) => ({ p: d.p, start: d.start, end: d.end }));
      }
      if (you && practice && you.aligned.length && marks.length) {
        const n = you.aligned.length;
        const anchors: [number, number][] = you.aligned.map((a, k) => {
          const j = marks.length === n ? k : Math.round((k / Math.max(1, n - 1)) * (marks.length - 1));
          const m = marks[j];
          return [(m.start + m.end) / 2, (a.start + a.end) / 2 + off];
        });
        toYou = warp(anchors);
        fromYou = warp(anchors.map(([a, b]) => [b, a]));
      }
      tt = {
        trace: traceOf(frames.map((x) => ({ t: toYou(x.t), f: x.f }))),
        phones: marks.map((m) => ({ ...m, start: toYou(m.start), end: toYou(m.end) })),
        duration: frames.length ? toYou(frames[frames.length - 1].t) : 1,
      };
    }
    const inv = you?.inv ? traceOf(you.inv.frames.map((f, i) => ({ t: i / you.inv!.rate + off, f }))) : null;
    return { you: yt, target: tt, inv, toYou, fromYou };
  }, [you, target, practice, off]);

  const cursor = () => {
    if (youClip && (youClip.playing || selected != null || !targetClip?.playing)) return youClip.time + off;
    if (targetClip) return timeline.toYou(targetClip.time);
    return null;
  };
  const seek = (t: number) => {
    if (youClip) {
      youClip.pause();
      youClip.seek(Math.max(0, t - off));
    }
    if (targetClip) {
      targetClip.pause();
      targetClip.seek(Math.max(0, timeline.fromYou(t)));
    }
    const k = you?.aligned?.findIndex((a) => t >= a.start + off - 0.02 && t <= a.end + off + 0.02) ?? -1;
    setSelected(k >= 0 ? k : null);
  };

  const toggleSound = () => {
    sound.on = !soundOn;
    setSoundOn(!soundOn);
    if (!sound.on && "speechSynthesis" in window) speechSynthesis.cancel();
    [targetClip, youClip].forEach((c) => c && (c.audio.muted = !sound.on));
  };

  const scope: ScopeData = { live: liveSrc, recorded: lastLive, you: liveSrc ? null : timeline.you, target: liveSrc ? null : timeline.target, inv: liveSrc ? null : timeline.inv, cursor, onSeek: seek, selected };
  const sel = selected != null ? you?.aligned?.[selected] : null;

  return (
    <div className="ar setu">
      <header className="ar-bar">
        <span className="ar-logo">Articulate</span>
        <nav className="ar-modes" role="tablist" style={{ display: "none" }}>
          <button role="tab" aria-selected={practice} className={practice ? "on" : ""} onClick={() => { setMode("practice"); clearAttempt(); setLiveSrc(null); }}>Practise a word</button>
          <button role="tab" aria-selected={!practice} className={!practice ? "on" : ""} onClick={() => { setMode("free"); clearAttempt(); setLiveSrc(null); }}>Free talk</button>
        </nav>
        <h1 className="ar-title">Synchronised capture: microphone · spectrogram · pitch · articulation · transcript</h1>
        <div className="ar-settings">
          <select aria-label="Language" value={lang} onChange={(e) => setLang(e.target.value)}>
            {LANGS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
          </select>
          <select aria-label="Advice language" value={coach} onChange={(e) => setCoach(e.target.value as CoachLang)}>
            <option value="en">advice: English</option>
            <option value="hi">advice: हिन्दी</option>
          </select>
          <button className={`ar-sound${soundOn ? " on" : ""}`} onClick={toggleSound} title="The heads are silent unless sound is on">{soundOn ? "🔊" : "🔇"}</button>
        </div>
      </header>

      <main className="ar-grid">
        <div className={`ar-cams${practice ? "" : " solo"}`}>
          <figure className={`ar-panel ar-cam${liveSrc && recording ? " lit" : ""}`}>
            <figcaption>{liveSrc && recording ? "Your mouth · live" : youClip ? `Your mouth · replay of your take${score != null && practice ? ` · score ${score}` : ""}` : "Your mouth"}</figcaption>
            <Head src={youSrc} title="" sub="" color={V.amber} facing={1} badge={liveSrc && recording ? "● LIVE" : undefined} note={busy.startsWith("Analys") ? "Analysing your take…" : undefined} />
          </figure>
          {practice && (
            <figure className={`ar-panel ar-cam${targetLit ? " lit" : ""}`}>
              <figcaption>{target ? (target.source === "reference" ? "Target · native recording" : `How “${target.text}” is made`) : "How it is made"}</figcaption>
              {targetClip ? (
                <Head src={targetClip} title="" sub="" color={V.green} facing={-1} turn={turnAngle} />
              ) : (
                <div className="ar-head ar-empty">
                  <ol className="ar-howto">
                    <li><b>Press ● Speak</b> and say a sentence, in any language</li>
                    <li><b>Watch</b> your mouth move live, on the left</li>
                    <li><b>Stop</b>: this side shows how it should sound and be made, sound by sound</li>
                  </ol>
                </div>
              )}
            </figure>
          )}
        </div>
        <div className="ar-right">
          <Panel kind="spec" title="Spectrogram" data={scope} className="big" />
          <Panel kind="wave" title={practice && !liveSrc && you ? "Microphone · sounds (top: target, bottom: you)" : "Microphone · sounds"} data={scope} className="big" />
        </div>
        <div className="ar-row">
          <Panel kind="pitch" title="Pitch · voicing" data={scope} />
          {LANES.map((l) => <Panel key={l.key} kind={l.key} title={l.label} data={scope} />)}
        </div>
      </main>

      <section className="ar-caption">
        <div className="ar-caption-top">
          <span>{practice ? (target ? `prompt: ${target.source === "reference" ? "native recording" : target.text}  /${target.ipa.replace(/[ˈˌ]/g, "")}/` : "say anything, in any language") : "free talk"}</span>
          <span>{busy || error || (!ready ? `loading speech models: ${health?.loading || "connecting"}…` : liveSrc ? <LiveClock live={liveSrc} /> : "")}</span>
        </div>
        <div className="ar-caption-main">
          <span className="ar-transcript">
            {liveSrc ? <LiveWords live={liveSrc} /> : sel ? `sound ${sel.index + 1}: /${sel.target}/ → you made /${sel.heard ?? "–"}/` : you ? (practice ? (target ? `“${target.text}”${you.issues?.length ? "  ·  click a red sound to compare" : "  ·  every sound landed"}` : "every sound landed") : lastLive?.transcript ? `“${lastLive.transcript}”` : you.ipa ?? "") : "press ● Speak and say a sentence"}
            {liveSrc && <span className="ar-caret"> ◀</span>}
          </span>
          <Phon src={youSrc} />
        </div>
        {sel && sel.status !== "good" && sel.advice && (
          <div className="ar-caption-advice">
            <span className="ar-coach-tag">what to change</span> {sel.advice[coach]}
            <button className="ar-link" onClick={() => { const was = sound.on; sound.on = true; say(sel.advice![coach], coach); sound.on = was; }}>🔊</button>
          </div>
        )}
      </section>

      <section className="ar-controls">
        {practice ? (
          <div className="ar-pick">
            <div className="ar-say">
              <form onSubmit={(e) => { e.preventDefault(); if (word.trim()) void loadTarget(word.trim(), lang); }}>
                <input value={word} onChange={(e) => setWord(e.target.value)} placeholder="Optional: type what you want to say" aria-label="Phrase to practise" />
                <button type="submit" disabled={!ready || !!busy || !word.trim()}>show me</button>
              </form>
              <span className="ar-hint">Speaking is preferred: Articulate analyses how you actually make each sound. Typing only shows how it should be made.</span>
            </div>
            <div className="ar-presets">
              {target && (
                <span className="ar-target-phones">
                  {target.tokens.map((tk, k) => {
                    const a = you?.aligned?.[k];
                    return (
                      <button key={k} className={`ar-phone ${a?.status ?? ""}${selected === k ? " sel" : ""}`} disabled={!a} onClick={() => a && seek((a.start + a.end) / 2 + off)} title={target.phones[k]?.desc}>
                        <b>{tk}</b>
                        {a && a.status !== "good" && <small>you: {a.heard ?? "–"}</small>}
                      </button>
                    );
                  })}
                </span>
              )}
            </div>
          </div>
        ) : (
          <div className="ar-pick ar-dim">Say anything. Your mouth, the spectrogram and the sounds follow you live.</div>
        )}
        <div className="ar-dock">
          <button className={`ar-big-mic${recording && recFor.current !== "word" ? " rec" : ""}`} disabled={!ready || !!busy || (recording && recFor.current === "word")} onClick={() => void record("speak")}>
            {micLabel}
          </button>
          <div className="ar-dock-side">
            {(targetClip || youClip) && !recording && (
              <div className="ar-play">
                {youClip && <button onClick={() => { targetClip?.pause(); setSelected(null); void youClip.play(speed); }}>▶ you</button>}
                {targetClip && practice && <button onClick={() => { youClip?.pause(); setSelected(null); void targetClip.play(speed); }}>▶ target</button>}
                {[1, 0.5, 0.25].map((s) => (
                  <button key={s} className={speed === s ? "on" : ""} onClick={() => setSpeed(s)}>{s === 1 ? "1×" : s === 0.5 ? "½×" : "¼×"}</button>
                ))}
              </div>
            )}
            {history.length > 0 && practice && (
              <div className="ar-history">tries {history.map((h, i) => <b key={i} className={h >= 85 ? "good" : h >= 50 ? "close" : "off"}>{h}</b>)}</div>
            )}
          </div>
        </div>
      </section>
      <footer className="ar-foot">The mouth shows the posture of each sound recognised in your voice (shapes from a physical vocal-tract model); the faint line is an acoustic-to-articulatory inversion estimate. Nothing is scanned.</footer>
    </div>
  );
}

function LiveWords(props: { live: LiveSource }) {
  useFrame();
  // words when the recogniser has them; until then the sounds heard so far, so there is always output
  const L = props.live;
  if (L.transcript) return <>{L.transcript}</>;
  const sounds = L.phones.slice(-14).map((p) => p.p).join(" ");
  const now = L.phoneAt()?.p;
  return <>{sounds ? `/${sounds}${now ? " " + now : ""}/` : now ? `/${now}/` : "listening…"}</>;
}
function LiveClock(props: { live: LiveSource }) {
  useFrame();
  return <>t = {props.live.now.toFixed(2)} s</>;
}
function Phon(props: { src: HeadSource }) {
  useFrame();
  const p = props.src.phoneAt();
  const a = lanesOf(props.src.artic() as unknown as Record<string, number>);
  return (
    <span className="ar-phon">
      phoneme <b>/{p?.p ?? "–"}/</b> <small>tip {a.tip.toFixed(2)} · jaw {a.jaw.toFixed(2)} · lips {a.lips.toFixed(2)}</small>
    </span>
  );
}