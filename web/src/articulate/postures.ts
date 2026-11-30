/**
 * Sound -> mouth posture. Every IPA sound the recognisers output has a posture rendered once by the
 * physical vocal-tract model (server /api/postures). The mouth moves between postures with a
 * critically damped approach, so motion is smooth and every shape on screen belongs to a sound.
 */
export type Artic = Record<string, number>;

export const REST: Artic = { jaw: 0.45, tbX: 4.6, tbY: 7.2, ttX: 6.6, ttY: 8.6, ttCurl: 0, root: 0, lipAp: 0.25, lipProt: 0, lipWidth: 0.5, labiodental: 0, velum: 0, larynx: 0, epilarynx: 0, ventricular: 0, lateral: 0, dorsum: 0 };
const KEYS = Object.keys(REST);
let table: Record<string, Artic> = {};
let loading: Promise<void> | null = null;

const ALIAS: Record<string, string> = { th: "tʰ", kh: "kʰ", ph: "pʰ", g: "ɡ", "gʰ": "ɡʰ", "t̪": "t", "d̪": "d", "t̪ʰ": "tʰ", "d̪ʰ": "d", aː: "ɑː", a: "a", ɐ: "ə", "ɚ": "ə", "ɜː": "ɜ" };

export function loadPostures(): Promise<void> {
  if (!loading)
    loading = fetch("/api/postures")
      .then((r) => (r.ok ? r.json() : {}))
      .then((j: Record<string, Artic>) => {
        table = { ...table, ...j };
        // the table grows on the server for a while after start: refresh once more
        if (Object.keys(j).length < 120) setTimeout(() => { loading = null; void loadPostures(); }, 20000);
      })
      .catch(() => { loading = null; });
  return loading;
}

/** posture for a sound; strips tone digits / length marks the recogniser may add */
export function postureOf(p: string | null | undefined): Artic | null {
  if (!p) return null;
  const cands = [p, ALIAS[p], p.replace(/[0-9.]/g, ""), p.replace(/ː/g, ""), p.slice(0, 2), p.slice(0, 1)];
  for (const c of cands) if (c && table[c]) return table[c];
  return null;
}

/** move `state` toward `target` over dt seconds (time constant tau) */
export function approach(state: Artic, target: Artic, dt: number, tau = 0.055): void {
  const k = 1 - Math.exp(-dt / tau);
  for (const key of KEYS) {
    const t = target[key] ?? REST[key];
    state[key] = (state[key] ?? REST[key]) + (t - (state[key] ?? REST[key])) * k;
  }
}

/** loudness opens the jaw a little on top of the sound's own shape (instant, local feedback) */
export function withLoudness(target: Artic, loud: number, voiced: boolean): Artic {
  if (loud < 0.02) return target;
  const out = { ...target };
  const closed = (target.lipAp ?? 1) < 0.05 || (target.labiodental ?? 0) > 0.5;
  if (!closed) out.jaw = Math.max(target.jaw ?? REST.jaw, REST.jaw + (voiced ? 0.9 : 0.4) * loud);
  return out;
}

/** offline: the posture track for a list of timed sounds, at `rate` frames per second */
export function simulate(phones: { p: string | null; start: number; end: number }[], duration: number, rate = 100): Artic[] {
  const n = Math.max(2, Math.ceil(duration * rate) + 1);
  const st: Artic = { ...REST };
  const out: Artic[] = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    while (j < phones.length && phones[j].end < t) j++;
    const ph = phones[j] && t >= phones[j].start - 0.02 ? phones[j] : null;
    const target = (ph && postureOf(ph.p)) || REST;
    approach(st, target, 1 / rate);
    out.push({ ...st });
  }
  return out;
}
