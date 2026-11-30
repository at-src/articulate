/** Browser speech recognition (Chrome / Edge: Web Speech API) for the live transcript. */
const LOCALE: Record<string, string> = { "en-us": "en-US", hi: "hi-IN", ta: "ta-IN", te: "te-IN", bn: "bn-IN", mr: "mr-IN", fr: "fr-FR" };

type Rec = { lang: string; continuous: boolean; interimResults: boolean; onresult: ((e: any) => void) | null; onend: (() => void) | null; onerror: ((e: any) => void) | null; start(): void; stop(): void };

export function speechAvailable(): boolean {
  const w = window as any;
  return !!(w.SpeechRecognition || w.webkitSpeechRecognition);
}

/** start listening; onText gets the running transcript (final + interim). Returns stop(). */
export function listen(lang: string, onText: (text: string, final: boolean) => void): (() => void) | null {
  const w = window as any;
  const C = w.SpeechRecognition || w.webkitSpeechRecognition;
  if (!C) return null;
  const r: Rec = new C();
  r.lang = LOCALE[lang] ?? lang;
  r.continuous = true;
  r.interimResults = true;
  let stopped = false;
  let done = "";
  r.onresult = (e: any) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const s = e.results[i][0].transcript;
      if (e.results[i].isFinal) done += s;
      else interim += s;
    }
    onText((done + interim).trim(), !interim);
  };
  r.onerror = () => {};
  r.onend = () => {
    if (!stopped) {
      try {
        r.start();
      } catch {
        /* already running */
      }
    }
  };
  try {
    r.start();
  } catch {
    return null;
  }
  return () => {
    stopped = true;
    try {
      r.stop();
    } catch {
      /* stopped */
    }
  };
}
