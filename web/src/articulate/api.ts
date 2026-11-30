/** Client for the phonix service (/api). */

export type ArticFrame = Record<string, number>;

export interface Detected {
  p: string;
  start: number;
  end: number;
  conf: number;
}

export interface Aligned {
  index: number;
  target: string;
  heard: string | null;
  p_target: number;
  start: number;
  end: number;
  status: "good" | "close" | "off";
  target_desc: string;
  heard_desc: string;
  advice?: { en: string; hi: string; focus: string };
}

export interface Render {
  wav: string;
  tele: string;
  rate: number;
  keys: string[];
  frames: number[][];
  marks: [number, string][];
}

export interface Target {
  text: string;
  lang: string;
  ipa: string;
  tokens: string[];
  source: "chimera" | "reference" | "voice";
  phones: { p: string; desc: string }[];
  render?: Render;
  render_error?: string;
  // reference recordings
  audio?: string;
  artic?: { rate: number; frames: ArticFrame[] };
  detected?: Detected[];
  duration?: number;
}

export interface Analysis {
  detected: Detected[];
  aligned: Aligned[];
  artic: { rate: number; frames: ArticFrame[] };
  audio: string;
  duration: number;
  ipa?: string;
  score?: number;
  issues?: Aligned[];
  ms: number;
  /** seconds of leading silence trimmed before analysis */
  offset?: number;
  /** the inversion model's own estimate (the head shows the sound-driven track in `artic`) */
  inv?: { rate: number; frames: ArticFrame[] };
}

export interface Health {
  ready: boolean;
  loading: string;
  error: string;
  device: string;
  chimera: boolean;
  calibrated: boolean;
  llm: string;
}

async function post<T>(path: string, form: FormData): Promise<T> {
  const r = await fetch(`/api/${path}`, { method: "POST", body: form });
  if (!r.ok) {
    let msg = `${r.status}`;
    try {
      msg = (await r.json()).detail ?? msg;
    } catch {
      /* not json */
    }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}

export async function health(): Promise<Health | null> {
  try {
    const r = await fetch("/api/health");
    return r.ok ? r.json() : null;
  } catch {
    return null;
  }
}

export function getTarget(text: string, lang: string, rate = 1): Promise<Target> {
  const f = new FormData();
  f.set("text", text);
  f.set("lang", lang);
  f.set("rate", String(rate));
  return post("target", f);
}

export function sendReference(audio: Blob, lang: string): Promise<Target & Analysis> {
  const f = new FormData();
  f.set("audio", audio, "ref.webm");
  f.set("lang", lang);
  return post("reference", f);
}

export function sendAttempt(audio: Blob, lang: string, tokens: string[]): Promise<Analysis> {
  const f = new FormData();
  f.set("audio", audio, "try.webm");
  f.set("lang", lang);
  f.set("tokens", tokens.join(" "));
  return post("attempt", f);
}

export function sendExplore(audio: Blob, lang: string): Promise<Analysis> {
  const f = new FormData();
  f.set("audio", audio, "explore.webm");
  f.set("lang", lang);
  return post("explore", f);
}

export function transcribe(audio: Blob, lang: string): Promise<{ text: string; lang: string }> {
  const f = new FormData();
  f.set("audio", audio, "say.webm");
  f.set("lang", lang);
  return post("transcribe", f);
}

export interface VoiceTarget extends Target {
  audio?: string;
  marks?: { p: string; start: number; end: number }[];
  duration?: number;
}
export function voiceTarget(text: string, lang: string): Promise<VoiceTarget> {
  const f = new FormData();
  f.append("text", text);
  f.append("lang", lang);
  return post("voice_target", f);
}
export function sendSpeak(audio: Blob, lang: string, text: string): Promise<{ target: VoiceTarget; you: Analysis }> {
  const f = new FormData();
  f.append("audio", audio, "take.webm");
  f.append("lang", lang);
  f.append("text", text);
  return post("speak", f);
}
