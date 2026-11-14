mod brain;
mod mic;
mod protocol;
mod resample;

use brain::Incoming;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let url = std::env::var("JARVIS_BRAIN_URL").unwrap_or_else(|_| "ws://127.0.0.1:7777".into());
    let mut link = brain::spawn(url.clone());
    println!("connecting to brain at {url}");

    while let Some(event) = link.rx.recv().await {
        match event {
            Incoming::Connected => println!("connected"),
            Incoming::Disconnected => println!("brain disconnected, reconnecting"),
            Incoming::Message(msg) => println!("{msg:?}"),
        }
    }
    Ok(())
}
