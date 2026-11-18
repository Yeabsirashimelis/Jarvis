# Jarvis

A voice assistant split into two processes:

- **core** (Rust) — microphone capture, wake word, end-of-speech detection, speech playback.
- **brain** (Node.js / TypeScript) — speech-to-text, the language model and its tools, long-term memory.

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

## What Jarvis can do

- **Open apps** — anything in the Start menu: "open VS Code", "open Spotify".
- **Open websites** — "open github.com", or a web search for anything else.
- **Play music** on YouTube, YouTube Music, Spotify, SoundCloud or local
  files. Name a platform, or Jarvis uses your default and asks for one the
  first time.
- **Control media** — play/pause, next, previous, volume.
- **Weather** — current conditions and the week ahead (Open-Meteo, no key).
- **Quick answers from the web** — "what's the dollar rate?", "who won
  Arsenal's last match?": Jarvis searches, reads the top pages and answers
  in a sentence. **Research** ("research Acme Corp") writes a cited report
  instead.
- **Files** — find files by name, type, size or age ("find my CV", "old
  installers in Downloads"), list a folder, open a file or show it in
  Explorer. Creating folders, renaming, moving, copying and deleting ask
  first, and deleting always goes to the Recycle Bin.
- **Anything else on the PC** — "how much space is left?", "what's using my
  memory?": Jarvis writes a PowerShell command, shows it on the approval
  card and runs it only after you say yes. Commands run as you, never as
  administrator, and are stopped after a minute by default.
- **Email** (Gmail, any number of accounts) — "any important emails?":
  Jarvis checks every connected inbox, judges what matters (jobs, real
  people, deadlines, bills, security alerts) and gives the gist. Before
  reading one she says whether it's short or long and asks: full text or
  summary. After reading an unread email she asks whether to mark it read.
  She also replies ("tell her Thursday works"), writes new emails, archives
  and moves mail to Trash. Nothing is sent or moved until you approve: the
  card shows the sending account, recipients, subject and the full text.
  "Save it as a draft" puts it in your Gmail drafts instead.
- **Calendar** (Google Calendar, every connected account) — "what's on today?", "am I free Friday afternoon?": Jarvis lists your events and the free time between them. She adds, moves and cancels events after you approve, and warns about clashes. The Command Center's TODAY panel shows the day's events, and ten minutes before a meeting Jarvis tells you out loud (only when she isn't busy talking to you). Say "push it back fifteen minutes" straight after a reminder.
- **Daily briefing** — "good morning", "brief me": your day in a few
  sentences, with today's events, the emails that actually matter and the
  weather. After your first conversation of the day Jarvis offers it once
  ("would you like a quick rundown of your day?").
- **Remember** — facts, people, plans and preferences you mention are saved
  permanently and recalled by meaning ("that job thing"). Say "forget that"
  to remove something. Passwords, PINs and card numbers are never stored.

When a request is missing something important (which platform, which city)
Jarvis asks one short question and offers to remember the answer.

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

### As a Windows app

```powershell
cd core; cargo build --release        # the voice core the app runs
cd ../desktop; npm install; npm run build
```

Run the installer from `desktop/target/release/bundle/nsis/` (to keep it
off a full system drive: `Jarvis_1.0.0_x64-setup.exe /D=D:\Apps\Jarvis`).
Jarvis then starts with Windows and lives in the tray:

- The window shows the Command Center; closing it keeps Jarvis running.
- **Ctrl+Space** makes her listen from any program.
- The tray menu pauses her voice (no listening, no speaking), restarts her,
  opens the logs (`data/logs/`), turns start-with-Windows on or off, and quits.
- The brain and voice core run in the background and are restarted if they
  stop. A brain or core you started yourself in a terminal is used as it is.
- When the window is hidden, Windows notifications tell you when she needs
  your OK or finishes a report.

### By hand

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

The first `cargo run` downloads ONNX Runtime into `core/target/ort-cache`,
and the brain downloads a small embedding model for memory search into
`models/hf` the first time it starts.

### Command Center

With the brain running, open <http://localhost:7777> in a browser. It shows
what Jarvis is doing as it happens (listening, thinking, speaking), the
conversation, running and recent tasks, a feed with links to research
reports and documents, and live CPU, memory and disk use. You can type
requests there too; Jarvis answers out loud when the core is running.

### Approvals

Anything that changes your PC waits for your say-so. Jarvis tells you what
she is about to do, and the Command Center shows an approval card with the
details (and the exact command, if there is one). Answer by saying "yes" or
"no" (she listens for it without the wake word), by typing it, or with the
card's buttons. No answer within a minute, a new request, or Stop all count
as no.

Some things are refused outright, whatever you answer: wiping or
repartitioning drives, changing Windows, Program Files or ProgramData,
deleting your main folders (Desktop, Documents, Downloads and so on) or
Jarvis's own files, switching off Defender, the firewall or UAC, and reading
saved passwords or credentials. The rules are in `brain/src/policy.ts`.

### Google accounts (Gmail and Calendar)

Open **Accounts** in the Command Center header. The first time, it walks you
through a free, five-minute Google Cloud setup (a project, the Gmail and
Calendar APIs, your accounts added as test users, and a "Desktop app"
client whose file you drop onto the page). In Google's testing mode each
account has to sign in again every 7 days; Jarvis tells you, and
**Reconnect** on the Accounts page takes one click. After that, **Connect a Google account** opens Google's sign-in,
where you pick any account, whichever Chrome profile the tab opens in.
Connect as many accounts as you like and give each a short name
("personal", "work"). You can also say "connect my Gmail".

Keys stay in `data/google/` on this PC. **Disconnect** deletes them and
tells Google to cancel the access.

To type to Jarvis instead of talking (handy for trying tools), run
`npm run chat` in `brain/`. It uses the same memory and tools.

Memory lives in `data/memory.db`. It never leaves your PC except for the
few memories relevant to a request, which are sent to the model with it.
Back it up by copying that file.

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
| `SERPER_API_KEY` | brain | optional, Google search ([serper.dev](https://serper.dev), 2,500 free searches) |
| `TAVILY_API_KEY` | brain | optional, search ([tavily.com](https://tavily.com), 1,000 free a month; refuses some countries) |
| `JARVIS_CHAT_MODEL` | brain | `openai/gpt-oss-120b` |
| `JARVIS_FALLBACK_MODELS` | brain | `openai/gpt-oss-20b,qwen/qwen3.8-27b` |
| `JARVIS_DATA_DIR` | brain | `data/` (memory database) |
| `JARVIS_STT_MODEL` | brain | `whisper-large-v3-turbo` |
| `JARVIS_PORT` | brain | `7777` |
| `JARVIS_USER_TITLE` | brain | `sir` |
| `JARVIS_BRAIN_URL` | core | `ws://127.0.0.1:7777` |
| `JARVIS_PIPER_BIN` | core | `bin/piper/piper.exe` |
| `JARVIS_VOICE` | core | `alan` |
| `JARVIS_MODELS_DIR` | core | `models/` |

Groq's free tier allows roughly 1,000 chat requests and 2,000
transcriptions per day, which is plenty for personal use. Groq refuses
many VPN addresses, so keep any VPN off while Jarvis runs.

Web search uses Tavily, then Serper, then DuckDuckGo (no key, but it blocks
automated searching after a few requests). A service that refuses a
request (blocked region, used-up free searches) is skipped for three hours.

## Development

```powershell
cd brain; npm test; npm run typecheck
cd core; cargo test
```
