# Jarvis

A voice assistant split into two processes:

- **core** (Rust) — microphone capture, wake word, end-of-speech detection, speech playback.
- **brain** (Node.js / TypeScript) — speech-to-text, language model, conversation state.

The two talk over a local WebSocket. See [docs/protocol.md](docs/protocol.md).

Everything runs on free services: Groq's free tier for transcription and
the language model, [Piper](https://github.com/rhasspy/piper) for local
text-to-speech, and [openWakeWord](https://github.com/dscripka/openWakeWord)
plus [Silero VAD](https://github.com/snakers4/silero-vad) for local listening.

```
mic ─► core ──PCM──► brain ──► Groq Whisper ──► Groq LLM (streamed)
                                                     │
speakers ◄── Piper ◄── core ◄──── one sentence at a time
```

## Requirements

- Windows 10/11 (Piper setup script and default paths are Windows-only for now)
- Node.js 23.6 or newer
- Rust (stable, MSVC toolchain)
- A free Groq API key from <https://console.groq.com/keys>

## Setup

```powershell
# 1. Voice and listening models
./scripts/setup-piper.ps1
./scripts/setup-listening.ps1

# 2. Brain
cd brain
npm install
copy .env.example .env   # then paste your GROQ_API_KEY into .env
```

The setup scripts put Piper in `bin/` and the voices and listening models
in `models/`. To keep them elsewhere, pass `-Destination D:\some\folder`
and set the `JARVIS_PIPER_BIN` / `JARVIS_MODELS_DIR` variables it prints.

## Running

In two terminals:

```powershell
cd brain; npm start
```

```powershell
cd core; cargo run --release
```

Say **"Hey Jarvis"**, wait for the chime, then ask your question. Jarvis
notices when you stop talking and answers. You can also say it in one go:
"Hey Jarvis, what time is it?"

**Space** starts listening without the wake word; pressing it again sends
immediately. Saying the wake word or pressing Space while Jarvis is talking
interrupts it. **V** switches voice. **Q** quits.

The first `cargo run` downloads ONNX Runtime into `core/target/ort-cache`.

## Voices

| Name | Model |
|---|---|
| `alan` (default) | Piper `en_GB-alan-medium` |
| `obadiah` | Piper `en_GB-semaine-medium`, speaker 2 |

Pick one at startup with `JARVIS_VOICE`, or press **V** while running.

## Troubleshooting

**"the microphone sent pure silence"** — Windows is handing apps an empty
signal. Check, in order:

1. The laptop's mic-mute key (often a function key with a crossed-out mic).
2. Settings → System → Sound → your microphone → **Audio enhancements**:
   set it to **Off**. On some Intel Smart Sound / Realtek laptops the
   default effects silence the mic for every app while the Windows level
   meter still moves.
3. Settings → Privacy & security → Microphone → allow desktop apps.

Use **Start test** and **Play** on that same page to confirm you can hear
your own recording before starting Jarvis.

## Configuration

| Variable | Where | Default |
|---|---|---|
| `GROQ_API_KEY` | brain | required |
| `JARVIS_CHAT_MODEL` | brain | `openai/gpt-oss-20b` |
| `JARVIS_STT_MODEL` | brain | `whisper-large-v3-turbo` |
| `JARVIS_PORT` | brain | `7777` |
| `JARVIS_USER_TITLE` | brain | `sir` |
| `JARVIS_BRAIN_URL` | core | `ws://127.0.0.1:7777` |
| `JARVIS_PIPER_BIN` | core | `bin/piper/piper.exe` |
| `JARVIS_VOICE` | core | `alan` |
| `JARVIS_MODELS_DIR` | core | `models/` |

Groq's free tier allows roughly 1,000 chat requests and 2,000
transcriptions per day, which is plenty for personal use.

## Development

```powershell
cd brain; npm test; npm run typecheck
cd core; cargo test
```
