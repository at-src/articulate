/**
 * Articulate: speak, and see how the sound was made inside the mouth, next to how it should be
 * made. Left head: you (articulation estimated from your audio). Right head: the target (CHIMERA's
 * physical vocal tract saying it, or a native reference recording, estimated the same way as you).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnatomyView3D, type HeadFeed } from "../ui/components/AnatomyView3D.tsx";
import { getModel } from "../ui/useModel.ts";
import { mouthWords } from "../ui/mouthWords.ts";
import { V } from "../ui/colors.ts";
import type { ViewFlags } from "../ui/render/anatomy.ts";
import { Clip, type PhoneMark } from "./clip.ts";
import * as api from "./api.ts";
import "./articulate.css";

type Mode = "learn" | "imitate" | "explore";
type CoachLang = "en" | "hi";
const VIEW: ViewFlags = { pressure: true, particles: true, grid: false, calipers: false };

const LANGS: { id: string; label: string; speech: string }[] = [
  { id: "en-us", label: "American English", speech: "en-US" },
  { id: "hi", label: "हिन्दी Hindi", speech: "hi-IN" },
  { id: "ta", label: "தமிழ் Tamil", speech: "ta-IN" },
  { id: "te", label: "తెలుగు Telugu", speech: "te-IN" },
  { id: "bn", label: "বাংলা Bengali", speech: "bn-IN" },
  { id: "fr", label: "Français", speech: "fr-FR" },
];
const PRESETS: { text: string; lang: string; note: string }[] = [
  { text: "think", lang: "en-us", note: "th, not t" },
  { text: "vest", lang: "en-us", note: "v, not w" },
  { text: "three", lang: "en-us", note: "th + r" },
  { text: "टमाटर", lang: "hi", note: "retroflex ट" },
  { text: "ताला", lang: "hi", note: "dental त" },
  { text: "ठंडा", lang: "hi", note: "aspirated ठ" },
  { text: "दाल", lang: "hi", note: "a name: Rahul" },
  { text: "தமிழ்", lang: "ta", note: "Tamil ழ" },
];

// ---------------------------------------------------------------- recording
function useRecorder(maxSec = 6) {
  const [recording, setRecording] = useState(false);
  const [level, setLevel] = useState(0);
  const rec = useRef<{ mr: MediaRecorder; chunks: Blob[]; stream: MediaStream; done: (b: Blob) => void; raf: number; timer: number } | null>(null);

  const stop = useCallback(() => {
    const r = rec.current;
    if (r && r.mr.state !== "inactive") r.mr.stop();
  }, []);

  const start = useCallback(async (): Promise<Blob> => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    const mr = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    return new Promise<Blob>((resolve) => {
      const tick = () => {
        an.getFloatTimeDomainData(buf);
        let s = 0;
        for (const x of buf) s += x * x;
        setLevel(Math.min(1, Math.sqrt(s / buf.length) * 6));
        if (rec.current) rec.current.raf = requestAnimationFrame(tick);
      };
      rec.current = { mr, chunks, stream, done: resolve, raf: requestAnimationFrame(tick), timer: window.setTimeout(stop, maxSec * 1000) };
      mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      mr.onstop = () => {
        const r = rec.current!;
        cancelAnimationFrame(r.raf);
        clearTimeout(r.timer);
        stream.getTracks().forEach((t) => t.stop());
        void ctx.close();
        rec.current = null;
        setRecording(false);
        setLevel(0);
        resolve(new Blob(chunks, { type: mr.mimeType || "audio/webm" }));
      };
      mr.start();
      setRecording(true);
    });
  }, [maxSec, stop]);

  return { recording, level, start, stop };
}

// ---------------------------------------------------------------- one head
function Head(props: { clip: Clip; title: string; sub: string; color: string; facing: 1 | -1; badge?: string }) {
  const { clip } = props;
  const feed = useMemo<HeadFeed>(() => {
    const model = getModel(clip.body, clip.sampleRate);
    return { model, view: VIEW, maxDpr: 1.5, facing: props.facing, pose: "side", frame: () => ({ tele: clip.tele(), artic: clip.artic(), epoch: clip.epoch }) };
  }, [clip, props.facing]);
  const overlay = useMemo(() => mouthWords(() => {
    const p = clip.phoneAt();
    return p ? { key: p, text: `/${p.p}/` } : null;
  }, props.color, props.facing), [clip, props.color, props.facing]);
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

function EmptyHead(props: { title: string; text: string; color: string }) {
  return (
    <section className="ar-head empty" style={{ "--accent": props.color } as React.CSSProperties}>
      <header>
        <span className="ar-head-title">{props.title}</span>
      </header>
      <div className="ar-head-view ar-empty">{props.text}</div>
    </section>
  );
}

// ---------------------------------------------------------------- page
export function ArticulatePage() {
  const [mode, setMode] = useState<Mode>("learn");
  const [lang, setLang] = useState("en-us");
  const [coach, setCoach] = useState<CoachLang>("en");
  const [word, setWord] = useState("");
  const [target, setTarget] = useState<api.Target | null>(null);
  const [targetClip, setTargetClip] = useState<Clip | null>(null);
  const [you, setYou] = useState<api.Analysis | null>(null);
  const [youClip, setYouClip] = useState<Clip | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [speed, setSpeed] = useState(1);
  const [history, setHistory] = useState<number[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [health, setHealth] = useState<api.Health | null>(null);
  const [, tick] = useState(0);
  const mic = useRecorder();
  const recFor = useRef<"word" | "attempt" | "reference" | "explore" | null>(null);

  // service status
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

  // re-render a few times a second while anything plays (timeline cursor)
  useEffect(() => {
    const id = setInterval(() => (targetClip?.playing || youClip?.playing) && tick((n) => n + 1), 100);
    const offs = [targetClip, youClip].filter(Boolean).map((c) => c!.subscribe(() => tick((n) => n + 1)));
    return () => {
      clearInterval(id);
      offs.forEach((o) => o());
    };
  }, [targetClip, youClip]);

  const speechLang = LANGS.find((l) => l.id === lang)?.speech ?? "en-US";

  const say = useCallback((text: string, l: CoachLang) => {
    if (!("speechSynthesis" in window)) return;
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = l === "hi" ? "hi-IN" : "en-IN";
    u.rate = 0.95;
    speechSynthesis.speak(u);
  }, []);

  const resetAttempt = () => {
    youClip?.pause();
    setYou(null);
    setYouClip(null);
    setSelected(null);
  };

  const loadTarget = useCallback(async (text: string, l: string) => {
    setError("");
    setBusy("Building the target articulation…");
    resetAttempt();
    setHistory([]);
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
        setTimeout(() => void c.play(1), 300);
      } else setTargetClip(null);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const record = async (what: "word" | "attempt" | "reference" | "explore") => {
    if (mic.recording) {
      mic.stop();
      return;
    }
    setError("");
    recFor.current = what;
    targetClip?.pause();
    youClip?.pause();
    let blob: Blob;
    try {
      blob = await mic.start();
    } catch {
      setError("Microphone not available. Allow mic access (the page must be on https or localhost).");
      return;
    }
    try {
      if (what === "word") {
        setBusy("Listening to what you want to learn…");
        const r = await api.transcribe(blob, lang);
        const text = r.text.replace(/[.,!?।"“”]/g, "").trim();
        if (!text) throw new Error("I did not catch a word. Try again.");
        // "I want to learn the word X" / "how do I say X" / "X बोलना सिखाओ": keep the X
        const m = text.match(/(?:\bword|\bsay|\bpronounce|\bname|\blearn|शब्द|नाम)\s+(?:is\s+|the\s+word\s+|to\s+say\s+)?(.+)$/i);
        let w = (m ? m[1] : text).replace(/\b(please|in\s+\w+|like\s+an?\s+\w+)$/i, "").trim();
        w = w.replace(/\s*(बोलना|कैसे|सिखाओ|बोलते|हैं|है|बोलें)+\s*$/u, "").trim() || text;
        if (w.split(/\s+/).length > 3) w = w.split(/\s+/).slice(-1)[0];
        await loadTarget(w, lang);
      } else if (what === "reference") {
        setBusy("Reading the reference speaker's articulation…");
        resetAttempt();
        setHistory([]);
        const r = await api.sendReference(blob, lang);
        setTarget({ ...r, text: r.ipa, lang, source: "reference" });
        const phones = r.detected.map((d) => ({ p: d.p, start: d.start, end: d.end }));
        const c = Clip.fromFrames(r.audio, r.artic.frames, r.artic.rate, phones);
        setTargetClip(c);
        setWord(`/${r.ipa}/`);
      } else if (what === "explore") {
        setBusy("Estimating your articulation…");
        const r = await api.sendExplore(blob, lang);
        setYou(r);
        const c = Clip.fromFrames(r.audio, r.artic.frames, r.artic.rate, r.detected.map((d) => ({ p: d.p, start: d.start, end: d.end })));
        setYouClip(c);
        setTimeout(() => void c.play(1), 200);
      } else {
        if (!target) return;
        setBusy("Comparing your sounds with the target…");
        const r = await api.sendAttempt(blob, lang, target.tokens);
        setYou(r);
        const phones = r.aligned.map((a) => ({ p: a.heard ?? "·", start: a.start, end: a.end, status: a.status }));
        const c = Clip.fromFrames(r.audio, r.artic.frames, r.artic.rate, phones);
        setYouClip(c);
        setHistory((h) => [...h, r.score ?? 0]);
        const first = r.issues?.[0];
        setSelected(first ? first.index : null);
        if (first) {
          freezeAt(first.index, c, targetClip);
          const adv = first.advice?.[coach];
          if (adv) say(adv, coach);
        } else say(coach === "hi" ? "बहुत बढ़िया! सारी आवाज़ें सही निकलीं।" : "Excellent. Every sound came through.", coach);
      }
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy("");
      recFor.current = null;
    }
  };

  /** pause both heads on phone k: the frozen side-by-side comparison */
  const freezeAt = (k: number, yc = youClip, tc = targetClip) => {
    const a = you?.aligned?.[k] ?? null;
    if (yc && yc.phones[k]) {
      yc.pause();
      const p = yc.phones[k];
      yc.seek((p.start + p.end) / 2);
    } else if (yc && a) yc.seek((a.start + a.end) / 2);
    if (tc && tc.phones.length) {
      tc.pause();
      const n = target?.tokens.length ?? tc.phones.length;
      const j = tc.phones.length === n ? k : Math.min(tc.phones.length - 1, Math.round((k / Math.max(1, n - 1)) * (tc.phones.length - 1)));
      const p = tc.phones[j];
      tc.seek(p.start + 0.6 * (p.end - p.start));
    }
    setSelected(k);
  };

  const playBoth = async () => {
    if (targetClip) await targetClip.playThrough(speed);
    if (youClip) await youClip.playThrough(speed);
  };

  const ready = !!health?.ready;
  const issue = selected != null ? you?.aligned?.[selected] : you?.issues?.[0];
  const score = you?.score;

  return (
    <div className="ar">
      <header className="ar-top">
        <div className="ar-brand">
          <span className="ar-logo">Articulate</span>
          <span className="ar-tag">See your voice from the inside</span>
        </div>
        <nav className="ar-modes" role="tablist">
          {(["learn", "imitate", "explore"] as Mode[]).map((m) => (
            <button key={m} role="tab" aria-selected={mode === m} className={mode === m ? "on" : ""} onClick={() => { setMode(m); resetAttempt(); if (m !== "learn") { setTarget(null); setTargetClip(null); } }}>
              {m === "learn" ? "Learn a sound" : m === "imitate" ? "Imitate a recording" : "Explore your voice"}
            </button>
          ))}
        </nav>
        <div className="ar-settings">
          <label>
            Language
            <select value={lang} onChange={(e) => setLang(e.target.value)}>
              {LANGS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
            </select>
          </label>
          <label>
            Coach
            <select value={coach} onChange={(e) => setCoach(e.target.value as CoachLang)}>
              <option value="en">English</option>
              <option value="hi">हिन्दी</option>
            </select>
          </label>
          <a className="ar-lab" href="?lab" title="CHIMERA's full vocal-tract lab: move the tongue and lips by hand">Lab ↗</a>
        </div>
      </header>

      {!ready && (
        <div className="ar-status">{health ? `Loading speech models: ${health.loading || "starting"}…` : "Connecting to the speech service…"}{health?.error ? ` (${health.error})` : ""}</div>
      )}

      {/* ---------- step 1: what to learn */}
      {mode === "learn" && (
        <section className="ar-pick">
          <div className="ar-say">
            <button className={`ar-mic big${mic.recording && recFor.current === "word" ? " rec" : ""}`} disabled={!ready || !!busy} onClick={() => void record("word")} style={{ "--lvl": mic.level } as React.CSSProperties}>
              {mic.recording && recFor.current === "word" ? "■ Stop" : "🎙 Say the word you want to learn"}
            </button>
            <form onSubmit={(e) => { e.preventDefault(); if (word.trim()) void loadTarget(word.trim(), lang); }}>
              <input value={word} onChange={(e) => setWord(e.target.value)} placeholder="…or type a word, a name, a phrase" aria-label="Word to learn" />
              <button type="submit" disabled={!ready || !!busy || !word.trim()}>Show me</button>
            </form>
          </div>
          <div className="ar-presets">
            {PRESETS.map((p) => (
              <button key={p.text} disabled={!ready || !!busy} onClick={() => void loadTarget(p.text, p.lang)}>
                <b>{p.text}</b>
                <small>{p.note}</small>
              </button>
            ))}
          </div>
        </section>
      )}
      {mode === "imitate" && (
        <section className="ar-pick">
          <p className="ar-hint">Play a native speaker (a video, a song, a friend) near the mic, or say it yourself the way they do. That recording becomes the target.</p>
          <div className="ar-say">
            <button className={`ar-mic big${mic.recording && recFor.current === "reference" ? " rec" : ""}`} disabled={!ready || !!busy} onClick={() => void record("reference")} style={{ "--lvl": mic.level } as React.CSSProperties}>
              {mic.recording && recFor.current === "reference" ? "■ Stop" : "🎙 Record the reference"}
            </button>
            <label className="ar-file">
              or upload audio
              <input type="file" accept="audio/*,video/*" disabled={!ready || !!busy} onChange={async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                setBusy("Reading the reference speaker's articulation…");
                try {
                  resetAttempt();
                  setHistory([]);
                  const r = await api.sendReference(f, lang);
                  setTarget({ ...r, text: r.ipa, lang, source: "reference" });
                  setTargetClip(Clip.fromFrames(r.audio, r.artic.frames, r.artic.rate, r.detected.map((d) => ({ p: d.p, start: d.start, end: d.end }))));
                  setWord(`/${r.ipa}/`);
                } catch (er) {
                  setError(String((er as Error).message ?? er));
                } finally {
                  setBusy("");
                }
              }} />
            </label>
          </div>
        </section>
      )}
      {mode === "explore" && (
        <section className="ar-pick">
          <p className="ar-hint">Say anything. Watch your tongue, jaw and lips move, estimated from your voice alone.</p>
          <div className="ar-say">
            <button className={`ar-mic big${mic.recording ? " rec" : ""}`} disabled={!ready || !!busy} onClick={() => void record("explore")} style={{ "--lvl": mic.level } as React.CSSProperties}>
              {mic.recording ? "■ Stop" : "🎙 Speak"}
            </button>
          </div>
        </section>
      )}

      {busy && <div className="ar-busy">{busy}</div>}
      {error && <div className="ar-error">{error}</div>}

      {/* ---------- the two heads */}
      <main className={`ar-stage${mode === "explore" ? " solo" : ""}`}>
        {youClip ? (
          <Head clip={youClip} title="You" sub="estimated from your audio" color={V.amber} facing={1} badge={score != null ? `${score}` : undefined} />
        ) : (
          <EmptyHead title="You" color={V.amber} text={mode === "explore" ? "Press Speak." : target ? "Now you: press “Your turn” and say it." : "Pick a word first."} />
        )}
        {mode !== "explore" &&
          (targetClip ? (
            <Head clip={targetClip} title={target?.source === "reference" ? "Reference" : "Target"} sub={target?.source === "reference" ? "estimated from the recording" : "CHIMERA physical vocal tract"} color={V.green} facing={-1} />
          ) : (
            <EmptyHead title="Target" color={V.green} text={target?.render_error ? `Target render failed: ${target.render_error}` : "The correct articulation appears here."} />
          ))}
      </main>

      {/* ---------- transport + phones */}
      {(targetClip || youClip) && (
        <section className="ar-transport">
          {mode !== "explore" && (
            <button className={`ar-mic${mic.recording && recFor.current === "attempt" ? " rec" : ""}`} disabled={!ready || !!busy || !target} onClick={() => void record("attempt")} style={{ "--lvl": mic.level } as React.CSSProperties}>
              {mic.recording && recFor.current === "attempt" ? "■ Stop" : history.length ? "🎙 Try again" : "🎙 Your turn"}
            </button>
          )}
          {targetClip && <button onClick={() => { youClip?.pause(); void targetClip.play(speed); }}>▶ {target?.source === "reference" ? "Reference" : "Target"}</button>}
          {youClip && <button onClick={() => { targetClip?.pause(); void youClip.play(speed); }}>▶ You</button>}
          {targetClip && youClip && <button onClick={() => void playBoth()}>▶ Both</button>}
          <span className="ar-speed">
            {[1, 0.5, 0.25].map((s) => (
              <button key={s} className={speed === s ? "on" : ""} onClick={() => setSpeed(s)}>{s === 1 ? "1×" : s === 0.5 ? "½×" : "¼×"}</button>
            ))}
            <small>slow motion</small>
          </span>
          {history.length > 0 && (
            <span className="ar-history" title="score per try">
              {history.map((h, i) => <b key={i} className={h >= 85 ? "good" : h >= 50 ? "close" : "off"}>{h}</b>)}
            </span>
          )}
        </section>
      )}

      {target && mode !== "explore" && (
        <section className="ar-phones">
          <span className="ar-ipa">/{target.ipa.replace(/[ˈˌ]/g, "")}/</span>
          {target.tokens.map((t, k) => {
            const a = you?.aligned?.[k];
            return (
              <button key={k} className={`ar-phone ${a?.status ?? ""}${selected === k ? " sel" : ""}`} disabled={!you} onClick={() => freezeAt(k)} title={a ? `${a.target_desc}; heard ${a.heard_desc}` : ""}>
                <b>{t}</b>
                {a && a.status !== "good" && <small>you: {a.heard ?? "–"}</small>}
              </button>
            );
          })}
        </section>
      )}
      {mode === "explore" && you && (
        <section className="ar-phones">
          <span className="ar-ipa">heard:</span>
          {you.detected.map((d, k) => (
            <button key={k} className="ar-phone" onClick={() => { youClip?.pause(); youClip?.seek((d.start + d.end) / 2); }}>
              <b>{d.p}</b>
            </button>
          ))}
        </section>
      )}

      {/* ---------- what to change */}
      {you && mode !== "explore" && (
        <section className="ar-coach">
          {issue && issue.status !== "good" && issue.advice ? (
            <>
              <h3>
                Sound {issue.index + 1}: target <b className="t">/{issue.target}/</b> <small>{issue.target_desc}</small> · you made <b className="y">/{issue.heard ?? "–"}/</b> <small>{issue.heard_desc}</small>
              </h3>
              <p className="ar-advice">{issue.advice[coach]}</p>
              <p className="ar-advice alt">{issue.advice[coach === "en" ? "hi" : "en"]}</p>
              <div className="ar-coach-row">
                <button onClick={() => say(issue.advice![coach], coach)}>🔊 Hear the advice</button>
                <button onClick={() => freezeAt(issue.index)}>⏸ Freeze both heads on this sound</button>
                {targetClip && <button onClick={() => void targetClip.play(0.25)}>▶ Target at ¼ speed</button>}
              </div>
              <p className="ar-note">The highlighted posture at each consonant comes from the sound the model heard; the movement in between is estimated from your audio by an articulatory inversion model. Neither is a scan of your real tongue.</p>
            </>
          ) : (
            <h3 className="ok">{score != null && score >= 85 ? "Every sound landed. Try a harder word, or change the language." : "Pick a sound above to compare it frame by frame."}</h3>
          )}
        </section>
      )}

      <footer className="ar-foot">
        <span>Voice in → phones (wav2vec2 IPA) · articulation (acoustic-to-articulatory inversion) · CHIMERA physical vocal tract</span>
        {health && <span>{health.device.toUpperCase()} · coach voice: browser · LLM coach: {health.llm}</span>}
      </footer>
    </div>
  );
}
