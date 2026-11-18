mod app;
mod brain;
mod endpoint;
mod keyboard;
mod level;
mod listener;
mod mic;
mod paths;
mod protocol;
mod resample;
mod speaker;
mod vad;
mod voices;
mod wakeword;

use tokio::sync::mpsc;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let url = std::env::var("JARVIS_BRAIN_URL").unwrap_or_else(|_| "ws://127.0.0.1:7777".into());

    let (audio_tx, audio_rx) = std::sync::mpsc::channel();
    let mic = mic::Microphone::open(audio_tx)?;
    println!("microphone: {} ({} Hz)", mic.name, mic.native_rate);

    let (events_tx, events_rx) = mpsc::unbounded_channel();
    let listener = listener::spawn(audio_rx, events_tx)?;

    let voice = match std::env::var("JARVIS_VOICE") {
        Ok(name) => voices::index_of(&name).unwrap_or_else(|| {
            eprintln!("unknown voice {name:?}; available: {}", voices::names());
            0
        }),
        Err(_) => 0,
    };
    println!("voice: {}", voices::VOICES[voice].label);

    let speaker = match speaker::Speaker::start(&voices::VOICES[voice]) {
        Ok(speaker) => Some(speaker),
        Err(err) => {
            eprintln!("speech output disabled: {err:#}");
            None
        }
    };

    println!("brain: {url}");
    if listener.wake_word_enabled {
        println!("say \"hey jarvis\" or press SPACE to talk, V to change voice, Q to quit");
    } else {
        println!("press SPACE to talk, V to change voice, Q to quit");
    }

    let link = brain::spawn(url);
    // Without a terminal (started by the desktop app) there are no keys to read;
    // the wake word and the Command Center still work.
    let _raw = match keyboard::RawMode::enable() {
        Ok(raw) => Some(raw),
        Err(err) => {
            eprintln!("no terminal, keyboard shortcuts off: {err}");
            None
        }
    };
    let keys = keyboard::spawn();

    app::App::new(listener.commands, speaker, voice, link, listener.mic_level)
        .run(keys, events_rx)
        .await
}
