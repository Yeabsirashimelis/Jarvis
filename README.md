# Jarvis

A voice assistant split into two processes:

- **core** (Rust) — microphone capture, push-to-talk, speech playback.
- **brain** (Node.js / TypeScript) — speech-to-text, language model, conversation state.

The two talk over a local WebSocket. See [docs/protocol.md](docs/protocol.md).

Everything runs on free services: Groq's free tier for transcription and
the language model, and Piper for local text-to-speech.

Setup instructions are coming as the components land.
