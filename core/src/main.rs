mod app;
mod brain;
mod endpoint;
mod keyboard;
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

    let (mic_tx, mic_rx) = mpsc::unbounded_channel();
    let mic = mic::Microphone::open(mic_tx)?;
    println!("microphone: {} ({} Hz)", mic.name, mic.native_rate);
    println!("brain: {url}");

    let speaker = match speaker::Speaker::start(speaker::PiperConfig::from_env()) {
        Ok(speaker) => Some(speaker),
        Err(err) => {
            eprintln!("speech output disabled: {err:#}");
            None
        }
    };

    let link = brain::spawn(url);
    let _raw = keyboard::RawMode::enable()?;
    let keys = keyboard::spawn();

    app::App::new(mic, speaker, link).run(keys, mic_rx).await
}
