# Articulate

**See your voice from the inside.**

Articulate is a voice-first pronunciation tool. You press Speak and say a sentence. A see-through
3D vocal tract on the left moves live with your voice. When you stop, the head on the right lights
up, says the same sentence in a natural voice and shows how each sound is made. Your take is then
scored sound by sound, and the sound that went wrong is explained in English or Hindi: where the
tongue tip goes, whether the air should stop or hiss, whether to add a puff of breath.

It works in both directions: Indians learning English sounds (th, v/w, s/z), learners of Hindi and
other Indian languages (dental त vs retroflex ट, aspirated थ, Tamil ழ), and anyone learning to say
an Indian name the way it is said.

![English: "The house of the strong wind", score 96, /s/ heard as /z/](docs/screenshot-english.png)

![Tamil sentence, score 82, tongue placement and airflow advice](docs/screenshot-tamil.png)

## Run it

```sh
docker compose up --build
```

Open http://localhost:8080 and allow the microphone. No `.env` file or API key is needed: every
model is open and runs inside the containers. On first start the speech service downloads its
pretrained models (about 3.5 GB, cached in a Docker volume); the page shows "Loading speech
models" until they are ready.

With an NVIDIA GPU (faster analysis):

```sh
docker compose -f docker-compose.yml -f docker-compose.gpu.yml up --build
```

All settings are optional; see `.env.example`.

## How to use it

Press **Speak** and say a word or sentence in English, Hindi, Tamil or another supported language.
While you speak, the left head lights up and your tongue, jaw and lips move live with your voice,
with the sounds and words you said shown above it. When you stop, the right head lights up, plays
the sentence in a natural voice and shows how each sound is made, turning slightly so the 3D shape
is visible. Every sound in your take is then scored, and the wrong one is explained in English or
Hindi.

An optional text box takes the sentence as text instead. Speaking is preferred: Articulate analyses
how you actually make each sound, while typing only shows how it should be made.

Every take can be replayed at 1×, ½× or ¼× speed, and clicking a sound in the phone strip freezes
both heads on that sound.

## How it works

```
microphone (browser)
  ├─ live mouth, every frame, in the browser: vowel resonances (LPC formants), hiss type (s, ʃ, f)
  │     and silence → the mouth shape CHIMERA makes for that sound (no network round trip;
  │     about 0.06 s to start moving, 0.15 s back to rest; works for "aaah" and "ssss")
  ├─ live transcript: the browser's Web Speech API (server faster-whisper as fallback)
  │  webm/opus + 16 kHz PCM stream
  ▼
phonix (FastAPI, Python)
  ├─ phone recognition: wav2vec2 CTC models that output IPA
  │     English and other languages: facebook/wav2vec2-lv-60-espeak-cv-ft
  │     Hindi: xnpx/wav2vec2-large-xlsr-ipa-phonemes (trained on IndicVoices)
  ├─ target phones: espeak-ng text-to-IPA, with Hindi dental/retroflex made explicit
  ├─ comparison: CTC forced alignment of the target phones + phonetic edit alignment
  │     against the decoded phones, per-phone support score
  ├─ articulation estimate: acoustic-to-articulatory inversion
  │     (HuBERT-large features → BiGRU → tongue tip/body/dorsum, lips, jaw at 100 Hz;
  │      Wu et al., "Speaker-Independent Acoustic-to-Articulatory Speech Inversion", ICASSP 2023)
  ├─ mapping to CHIMERA's anatomy: a linear map learned by self-calibration (below)
  ├─ target voice: edge-tts neural voice (hi-IN, ta-IN, en-US and others) says the sentence;
  │     wav2vec2 forced alignment times each sound, and the right head plays CHIMERA's posture
  │     for it in step with the audio (offline fallback: CHIMERA renders audio and motion itself)
  ├─ feedback: generated from the phonetic features of the target and the heard phone
  │     (place, manner, voicing, aspiration; vowel height, backness, rounding), in English and Hindi
  ├─ live sounds: the phone model on the last second of audio every 50 ms (WebSocket /api/live)
  └─ transcript fallback: faster-whisper (small on CPU, large-v3-turbo on GPU)
  ▼
web (CHIMERA fork: Rust → WebAssembly physical vocal-tract model + three.js heads)
```

**Self-calibration.** The inversion model predicts positions in its own normalised units, while
CHIMERA's anatomy is in centimetres. To connect them, CHIMERA renders random utterances from
postures it knows exactly, the inversion model estimates articulation from that synthetic audio,
and ridge regression maps one onto the other (`phonix/calibrate.py`). Held-out R² on 14,876 frames:
tongue body x 0.74, tongue body y 0.65, jaw 0.62, lip aperture 0.63, lip protrusion 0.62, lip
spreading 0.68, tongue tip y 0.53, tongue tip x 0.38, retroflex curl 0.19.

Because the tongue tip is the least recoverable articulator, the replay of a take shows the
canonical CHIMERA posture of each sound the phone model actually heard, and the inversion estimate
is drawn as a faint line in the articulation charts. The interface states this under every
comparison. CHIMERA's inventory was extended with dental t̪, d̪ and n̪, so the target head makes
Hindi त, द and न with the tongue tip against the upper teeth.

## Measured

Run on real recordings, not on the developer's voice:

- **Native Hindi speakers** (Wikimedia Commons / Lingua Libre word recordings): टमाटर decoded as
  ʈəmɑːʈərə (retroflex), ताला as t̪ɑːlɑː (dental), तोता as t̪oːt̪ɑː, ठंडा as ʈʰⁿɖɑː (aspirated
  retroflex), खाना as kʰɑːnɑː (aspirated). Native ताला and टमाटर score 100 against their targets.
- **American English t on a Hindi word**: a US voice saying "tin" and "tink" is decoded by the
  Hindi model as ʈʰ, the retroflex. This is the contrast an English speaker misses in त.
- **Indian-accented English** (en-IN voice): "think" is heard as tʰɪŋ (a stop instead of θ) and
  "vest" as west; Articulate flags both and gives the place/manner fix.
- **L2-ARCTIC, Hindi-L1 speakers ASI, RRBI, TNI (24 sentences)** against the same sentences by a
  US voice: mean score 89 vs 92. Flag rate on /w/: 22% for the Hindi-L1 speakers (heard as v or f),
  0% for the US voice. /θ/ and /ð/ were produced natively by these speakers and were not flagged.

## Limitations

- The left head is an estimate. A microphone cannot see the tongue; the movement comes from a model
  trained on American English articulography, and consonant postures come from the recognised
  sound.
- The live head shows vowels, hisses and silence as they happen; short consonants (t, k, p) show as
  a quick closure, and their exact place appears in the replay of the take.
- The Hindi phone model has no published accuracy figures. Tamil and other languages use the
  multilingual English-pretrained model; ழ is shown as a target but its detection is not validated.
- The Hindi phone model has no alveolar t/d category. Against a dental or retroflex Hindi target,
  its palatal outputs c/cʰ/ɟ (what it returns for an English alveolar t/d) are reported as alveolar
  t/tʰ/d.
- Spoken word requests use Whisper and can mishear a word; the text box corrects it.

## Third-party components

| Component | Use | License |
| --- | --- | --- |
| [CHIMERA](https://github.com/jamesondh/chimera-vocal-synth) | physical vocal-tract synthesis, 3D heads (forked in `web/`) | MIT |
| [articulatory](https://github.com/articulatory/articulatory) inversion weights | speech → EMA articulation | Apache-2.0 |
| facebook/hubert-large-ll60k | inversion features | Apache-2.0 |
| facebook/wav2vec2-lv-60-espeak-cv-ft | IPA phone recognition | Apache-2.0 |
| xnpx/wav2vec2-large-xlsr-ipa-phonemes | Hindi IPA phone recognition | Apache-2.0 |
| faster-whisper (OpenAI Whisper) | transcript fallback | MIT |
| edge-tts | natural target voice | LGPL-3.0 |
| espeak-ng | text → IPA | GPL-3.0 (called as a program) |

## Credits

Articulate is built on [CHIMERA](https://github.com/jamesondh/chimera-vocal-synth) by Jameson Hodge,
an open-source physical vocal-tract synthesiser. Its articulatory model, WebAssembly synth and 3D
anatomy views are the foundation of both heads. This repository contains a fork of it in `web/`,
extended with dental t̪, d̪ and n̪ and the Articulate page. Thanks also to the authors of the
articulatory inversion model (Wu et al.), the wav2vec2 IPA phone models, Whisper, eSpeak NG and
edge-tts, and to the L2-ARCTIC, IndicTTS and Lingua Libre recordings used for evaluation.

## Repository

```
web/       CHIMERA fork + the Articulate page (web/src/articulate/)
phonix/    speech service (FastAPI): recognition, alignment, inversion, target voice, feedback
docs/      screenshots
docker-compose.yml, docker-compose.gpu.yml, .env.example
```

## License

MIT, see `LICENSE`. CHIMERA is MIT licensed (`web/LICENSE`); third-party models and tools keep
their own licences, listed above.