# Core ↔ Brain protocol

The brain runs a WebSocket server (default `ws://127.0.0.1:7777`). The core
connects as a client. Control messages are JSON text frames; audio is sent as
binary frames.

## Audio format

Microphone audio sent by the core is raw PCM: **16 kHz, mono, signed 16-bit
little-endian**. The core resamples and downmixes before sending.

## Core → Brain

| Message | Fields | Meaning |
|---|---|---|
| `hello` | `version` | Sent once after connecting. |
| `utterance_start` | `turn` | User started speaking. `turn` is a counter owned by the core. |
| *(binary frame)* | — | PCM audio for the current utterance. |
| `utterance_end` | `turn` | User finished speaking; brain should transcribe and respond. |
| `utterance_cancel` | `turn` | The core listened (after the wake word, or for a reply after Jarvis spoke) but nobody spoke. No audio follows for this turn. |
| `interrupt` | — | User cut in. Brain cancels any in-flight response. |
| `level` | `mic`, `voice` | Loudness (RMS, 0–1) of the microphone while listening and of Jarvis's voice while speaking, about 14 times a second. Used to animate the Command Center. |

## Brain → Core

| Message | Fields | Meaning |
|---|---|---|
| `transcript` | `turn`, `text` | What the brain heard. |
| `no_speech` | `turn` | The utterance was too short or contained no recognizable speech. Followed by `reply_end`. |
| `speak` | `turn`, `text` | One sentence to synthesize and play. Sent incrementally while the reply streams. |
| `reply_end` | `turn`, `listen` (optional) | No more `speak` messages for this turn. `listen: true` means Jarvis asked a question, so the core listens for the answer without the wake word once she has finished speaking. |
| `stop` | — | Drop queued speech and stop playback now. |
| `listen` | — | Start listening now, as if the wake word was heard. Sent when the Command Center's mic button is pressed. |
| `error` | `message` | Something failed; core shows it to the user. |

## Example turn

```
core  → {"type":"utterance_start","turn":3}
core  → <binary PCM> ...
core  → {"type":"utterance_end","turn":3}
brain → {"type":"transcript","turn":3,"text":"What time is it?"}
brain → {"type":"speak","turn":3,"text":"It's half past nine, sir."}
brain → {"type":"reply_end","turn":3}
```

Messages carrying a `turn` older than the current one are ignored by both
sides, which makes interruption race-free.
