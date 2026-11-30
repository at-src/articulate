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
import { LiveSource } from "./live.ts";
import { Scopes, lanesOf, traceOf, warp, type PhoneBox, type Trace } from "./Scopes.tsx";
import * as api from "./api.ts";
import "./articulate.css";

type Mode = "practice" | "free";
type CoachLang = "en" | "hi";
const VIEW: ViewFlags = { pressure: true, particles: true, grid: false, calipers: false };

const LANGS: { id: string; label: string }[] = [
  { id: "en-us", label: "English (US)" },
  { id: "hi", label: "हिन्दी Hindi" },
  { id: "ta", label: "தமிழ் Tamil" },
  { id: "te", label: "తెలుగు Telugu" },
  { id: "bn", label: "বাংলা Bengali" },
  { id: "mr", label: "मराठी Marathi" },
  { id: "fr", label: "Français" },
];
const PRESETS: { text: string; lang: string; note: string }[] = [
  { text: "think", lang: "en-us", note: "th, not t" },
  { text: "vest", lang: "en-us", note: "v, not w" },
  { text: "three", lang: "en-us", note: "th + r" },
  { text: "टमाटर", lang: "hi", note: "curled ट" },
  { text: "ताला", lang: "hi", note: "dental त" },
  { text: "ठंडा", lang: "hi", note: "breathy ठ" },
  { text: "दाल", lang: "hi", note: "the name Rahul" },
  { text: "தமிழ்", lang: "ta", note: "Tamil ழ" },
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
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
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
function Head(props: { src: HeadSource; title: string; sub: string; color: string; facing: 1 | -1; badge?: string }) {
  const { src } = props;
  const feed = useMemo<HeadFeed>(() => {
    const model = getModel(src.body, src.sampleRate);
    return { model, view: VIEW, maxDpr: 1.5, facing: props.facing, pose: "side", frame: () => ({ tele: src.tele(), artic: src.artic(), epoch: src.epoch }) };
  }, [src, props.facing]);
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
      <header>
        <span className="ar-head-title">{props.title}</span>
        <span className="ar-head-sub">{props.sub}</span>
        {props.badge && <span className="ar-badge">{props.badge}</span>}
      </header>
      <div className="ar-head-view">
        <AnatomyView3D feed={feed} readouts={false} overlay={overlay} />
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
  const [soundOn, setSoundOn] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [speed, setSpeed] = useState(1);
  const [history, setHistory] = useState<number[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [health, setHealth] = useState<api.Health | null>(null);
  const [lastLive, setLastLive] = useState<LiveSource | null>(null);
  const mic = useRecorder();
  const recFor = useRef<"word" | "attempt" | "reference" | "free" | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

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

  const loadTarget = useCallback(async (text: string, l: string) => {
    setError("");
    setBusy("Preparing the target…");
    clearAttempt();
    setHistory([]);
    setMode("practice");
    try {
      const t = await api.getTarget(text, l);
      setTarget(t);
      setWord(text);
      setLang(l);
      if (t.render) {
        const marks = t.render.marks;
        const phones: PhoneMark[] = marks.map(([s, p], i) => ({ p, start: s, end: i + 1 < marks.length ? marks[i + 1][0] : s + 0.12 }));
        const c = await Clip.fromTele(t.render.wav, t.render.tele, phones);
        setTargetClip(c);
        setTimeout(() => void c.play(0.5), 300);
      } else setTargetClip(null);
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

  const record = async (what: "word" | "attempt" | "reference" | "free") => {
    if (mic.recording) {
      mic.stop();
      return;
    }
    setError("");
    recFor.current = what;
    targetClip?.pause();
    youClip?.pause();
    let live: LiveSource | null = null;
    const goLive = what === "attempt" || what === "free";
    let blob: Blob;
    try {
      blob = await mic.start(
        goLive
          ? (stream) => {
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
          : undefined,
      );
      (live as LiveSource | null)?.stop();
    } catch {
      setError("Microphone not available. Allow microphone access for this page.");
      recFor.current = null;
      return;
    }
    try {
      if (what === "word") {
        setBusy("Understanding what you want to learn…");
        const r = await api.transcribe(blob, lang);
        const text = r.text.replace(/[.,!?।"“”]/g, "").trim();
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
        setYou(r);
        setYouClip(Clip.fromFrames(r.audio, r.artic.frames, r.artic.rate, r.detected.map((d) => ({ p: d.p, start: d.start, end: d.end }))));
        setLiveSrc(null);
      } else {
        if (!target) return;
        setBusy("Scoring every sound…");
        const r = await api.sendAttempt(blob, lang, target.tokens);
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
  const micLabel = recording ? "■  Stop" : !practice ? "●  Start talking" : !target ? "Choose a word first" : history.length ? "●  Try again" : "●  Say it";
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
    return { you: yt, target: tt, toYou, fromYou };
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

  return (
    <div className="ar">
      <header className="ar-top">
        <div className="ar-brand">
          <span className="ar-logo">Articulate</span>
          <span className="ar-tag">See your voice from the inside</span>
        </div>
        <nav className="ar-modes" role="tablist">
          <button role="tab" aria-selected={practice} className={practice ? "on" : ""} onClick={() => { setMode("practice"); clearAttempt(); setLiveSrc(null); }}>
            Practise a word
          </button>
          <button role="tab" aria-selected={!practice} className={!practice ? "on" : ""} onClick={() => { setMode("free"); clearAttempt(); setLiveSrc(null); }}>
            Free talk
          </button>
        </nav>
        <div className="ar-settings">
          <label>
            Language
            <select value={lang} onChange={(e) => setLang(e.target.value)}>
              {LANGS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
            </select>
          </label>
          <label>
            Advice in
            <select value={coach} onChange={(e) => setCoach(e.target.value as CoachLang)}>
              <option value="en">English</option>
              <option value="hi">हिन्दी</option>
            </select>
          </label>
          <button className={`ar-sound${soundOn ? " on" : ""}`} onClick={toggleSound} title="The heads are silent unless sound is on">
            {soundOn ? "🔊 Sound on" : "🔇 Sound off"}
          </button>
        </div>
      </header>

      <div className="ar-strip-title">
        Synchronised capture · microphone · spectrogram · pitch · articulation · sounds · transcript
        {!ready && <span className="ar-status"> — loading speech models: {health?.loading || "connecting"}…</span>}
        {busy && <span className="ar-busy"> — {busy}</span>}
        {error && <span className="ar-error"> — {error}</span>}
      </div>

      <main className="ar-instrument">
        <div className={`ar-heads${practice ? "" : " solo"}`}>
          <Head src={youSrc} title="You" sub={liveSrc ? (recording ? "live from your voice" : "finishing…") : youClip ? "your take, estimated from audio" : "your mouth, from your voice"} color={V.amber} facing={1} badge={liveSrc && recording ? "● LIVE" : score != null && practice ? `${score}` : undefined} />
          {practice &&
            (targetClip ? (
              <Head src={targetClip} title="Target" sub={target?.source === "reference" ? "native recording" : "how it should be made"} color={V.green} facing={-1} badge={target?.source === "reference" ? undefined : target?.text} />
            ) : (
              <section className="ar-head empty" style={{ "--accent": V.green } as React.CSSProperties}>
                <header>
                  <span className="ar-head-title">Target</span>
                </header>
                <div className="ar-head-view ar-empty">
                  <ol className="ar-howto">
                    <li><b>Choose</b> a word below, or say it</li>
                    <li><b>Press ● Say it</b> and speak: your head moves live</li>
                    <li><b>See</b> where your mouth differs, sound by sound</li>
                  </ol>
                </div>
              </section>
            ))}
        </div>
        <section className="ar-scopes">
          <Scopes live={liveSrc} recorded={lastLive} you={liveSrc ? null : timeline.you} target={liveSrc ? null : timeline.target} cursor={cursor} onSeek={seek} selected={selected} />
          <div className="ar-legend">
            <span className="you">━ you</span>
            {practice && <span className="target">┅ target</span>}
            <span className="dim">click the timeline to compare any moment</span>
          </div>
        </section>
      </main>

      <Readout live={liveSrc} src={youSrc} you={you} selected={selected} practice={practice} />

      <section className="ar-controls">
        {practice ? (
          <div className="ar-pick">
            <div className="ar-say">
              <button className={`ar-ask${recording && recFor.current === "word" ? " rec" : ""}`} disabled={!ready || !!busy || (recording && recFor.current !== "word")} onClick={() => void record("word")}>
                {recording && recFor.current === "word" ? "■ Done" : "🎙 Say the word"}
              </button>
              <form onSubmit={(e) => { e.preventDefault(); if (word.trim()) void loadTarget(word.trim(), lang); }}>
                <input value={word} onChange={(e) => setWord(e.target.value)} placeholder="or type a word, a name, a phrase…" aria-label="Word to learn" />
                <button type="submit" disabled={!ready || !!busy || !word.trim()}>Show me</button>
              </form>
              <button className="ar-link" disabled={!ready || !!busy} onClick={() => fileRef.current?.click()} title="Use a native speaker's recording as the target">
                ⬆ native recording
              </button>
              <input ref={fileRef} type="file" accept="audio/*,video/*" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void useReference(f); e.target.value = ""; }} />
            </div>
            <div className="ar-presets">
              {PRESETS.map((p) => (
                <button key={p.text} className={target?.text === p.text ? "on" : ""} disabled={!ready || !!busy} onClick={() => void loadTarget(p.text, p.lang)}>
                  <b>{p.text}</b>
                  <small>{p.note}</small>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="ar-pick ar-dim">Say anything, in any of the languages. Your mouth, the spectrogram and the sounds follow you live.</div>
        )}
        <div className="ar-dock">
          <button className={`ar-big-mic${recording && recFor.current !== "word" ? " rec" : ""}`} disabled={!ready || !!busy || (practice && !target) || (recording && recFor.current === "word")} onClick={() => void record(practice ? "attempt" : "free")}>
            {micLabel}
          </button>
          <div className="ar-dock-side">
            {(targetClip || youClip) && !recording && (
              <div className="ar-play">
                {youClip && <button onClick={() => { targetClip?.pause(); setSelected(null); void youClip.play(speed); }}>▶ you</button>}
                {targetClip && practice && <button onClick={() => { youClip?.pause(); setSelected(null); void targetClip.play(speed); }}>▶ target</button>}
                <span className="ar-speed">
                  {[1, 0.5, 0.25].map((s) => (
                    <button key={s} className={speed === s ? "on" : ""} onClick={() => setSpeed(s)}>{s === 1 ? "1×" : s === 0.5 ? "½×" : "¼×"}</button>
                  ))}
                </span>
              </div>
            )}
            {history.length > 0 && practice && (
              <div className="ar-history" title="score per try">
                tries {history.map((h, i) => <b key={i} className={h >= 85 ? "good" : h >= 50 ? "close" : "off"}>{h}</b>)}
              </div>
            )}
          </div>
        </div>
      </section>

      {target && practice && (
        <section className="ar-wordbar">
          <span className="ar-target-word">{target.source === "reference" ? "native recording" : target.text}</span>
          <span className="ar-target-ipa">/{target.ipa.replace(/[ˈˌ]/g, "")}/</span>
          <span className="ar-target-phones">
            {target.tokens.map((t, k) => {
              const a = you?.aligned?.[k];
              return (
                <button key={k} className={`ar-phone ${a?.status ?? ""}${selected === k ? " sel" : ""}`} disabled={!a} onClick={() => a && seek((a.start + a.end) / 2 + off)} title={target.phones[k]?.desc}>
                  <b>{t}</b>
                  {a && a.status !== "good" && <small>you: {a.heard ?? "–"}</small>}
                </button>
              );
            })}
          </span>
          {targetClip && <button className="ar-link" onClick={() => { setSelected(null); void targetClip.play(0.25); }}>▶ watch the target slowly</button>}
        </section>
      )}

      {you && practice && (
        <section className="ar-coach">
          {issue && issue.status !== "good" && issue.advice ? (
            <>
              <div className="ar-coach-head">
                <span className="ar-coach-tag">What to change</span>
                <span>
                  sound {issue.index + 1}: target <b className="t">/{issue.target}/</b> <small>{issue.target_desc}</small> · you made <b className="y">/{issue.heard ?? "–"}/</b> <small>{issue.heard_desc}</small>
                </span>
              </div>
              <p className="ar-advice">{issue.advice[coach]}</p>
              <div className="ar-coach-row">
                <button onClick={() => { const was = sound.on; sound.on = true; say(issue.advice![coach], coach); sound.on = was; }}>🔊 read it to me</button>
                <span className="ar-dim">Both heads are paused on this sound.</span>
              </div>
            </>
          ) : selected == null && (you.issues?.length ?? 0) > 0 ? (
            <div className="ar-coach-head"><span className="ar-coach-tag">{you.issues!.length} sound{you.issues!.length > 1 ? "s" : ""} to fix</span><span>Click a red sound to compare it.</span></div>
          ) : (
            <div className="ar-coach-head ok">
              <span className="ar-coach-tag good">{(you.issues?.length ?? 0) === 0 ? "All sounds landed" : "This sound landed"}</span>
              <span>Try a harder word, another language, or a native recording.</span>
            </div>
          )}
        </section>
      )}

      <footer className="ar-foot">
        The left head and the traces are estimates from your audio, not a scan: movement from an articulatory inversion model, consonant postures from the sound that was heard. The right head is a physical vocal-tract simulation.
      </footer>
    </div>
  );
}

/** the amber readout line: what is being said and what the mouth is doing right now */
function Readout(props: { live: LiveSource | null; src: HeadSource; you: api.Analysis | null; selected: number | null; practice: boolean }) {
  useFrame();
  const { live, src } = props;
  const a = src.artic() as unknown as Record<string, number>;
  const l = lanesOf(a);
  const f = live?.features() ?? { pitch: 0, loud: 0 };
  const ph = src.phoneAt();
  const text = live ? live.transcript : props.you && !props.practice ? "" : "";
  const sel = props.selected != null ? props.you?.aligned?.[props.selected] : null;
  return (
    <section className="ar-readout">
      <span className="ar-transcript">
        {live ? (text ? `“${text}”` : "listening…") : sel ? `sound ${sel.index + 1}: /${sel.target}/ → you /${sel.heard ?? "–"}/` : props.you ? "take analysed · click the timeline or a sound" : "press ● and speak"}
        {live && <span className="ar-caret">◀</span>}
      </span>
      <span className="ar-mono">
        sound <b>/{ph?.p ?? "–"}/</b> · tongue tip <b>{l.tip.toFixed(2)}</b> · tongue body <b>{l.body.toFixed(2)}</b> · jaw <b>{l.jaw.toFixed(2)}</b> · lips <b>{l.lips.toFixed(2)}</b>
        {live && (
          <>
            {" "}· voice <b>{f.pitch ? "on" : "off"}</b> · <b>{f.pitch ? `${Math.round(f.pitch)} Hz` : "– Hz"}</b>
          </>
        )}
      </span>
    </section>
  );
}
