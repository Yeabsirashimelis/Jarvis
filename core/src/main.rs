mod app;
mod brain;
mod endpoint;
mod keyboard;
mod listener;
mod mic;
mod protocol;
mod resample;
mod speaker;
mod vad;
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

    let speaker = match speaker::Speaker::start(speaker::PiperConfig::from_env()) {
        Ok(speaker) => Some(speaker),
        Err(err) => {
            eprintln!("speech output disabled: {err:#}");
            None
        }
    };

    println!("brain: {url}");
    if listener.wake_word_enabled {
        println!("say \"hey jarvis\" or press SPACE to talk, Q to quit");
    } else {
        println!("press SPACE to talk, Q to quit");
    }

    let link = brain::spawn(url);
    let _raw = keyboard::RawMode::enable()?;
    let keys = keyboard::spawn();

    app::App::new(listener.commands, speaker, link)
        .run(keys, events_rx)
        .await
}
