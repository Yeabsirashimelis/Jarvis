//! A live connection to the brain, the same one the Command Center uses: it
//! tells the supervisor whether a voice core is connected, and the app when
//! something deserves a notification.

use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tungstenite::Message;

pub enum Event {
    /// Jarvis is waiting for a yes or no.
    Approval(String),
    /// A research report or document is ready.
    Artifact(String),
}

fn url(port: u16) -> String {
    format!("ws://127.0.0.1:{port}/ui")
}

pub fn start(port: u16, core_connected: Arc<AtomicBool>, link_up: Arc<AtomicBool>, on_event: impl Fn(Event) + Send + 'static) {
    std::thread::Builder::new()
        .name("link".into())
        .spawn(move || loop {
            if let Ok((mut socket, _)) = tungstenite::connect(url(port)) {
                link_up.store(true, Ordering::SeqCst);
                while let Ok(message) = socket.read() {
                    let Ok(text) = message.to_text() else { continue };
                    let Ok(json) = serde_json::from_str::<Value>(text) else { continue };
                    match json["type"].as_str() {
                        Some("snapshot") => core_connected.store(json["coreConnected"].as_bool().unwrap_or(false), Ordering::SeqCst),
                        Some("core") => core_connected.store(json["connected"].as_bool().unwrap_or(false), Ordering::SeqCst),
                        Some("approval") => {
                            if let Some(title) = json["request"]["title"].as_str() {
                                on_event(Event::Approval(title.to_string()));
                            }
                        }
                        // Feed lines with a link are finished reports and documents.
                        Some("feed") if json["item"]["link"].is_string() => {
                            if let Some(text) = json["item"]["text"].as_str() {
                                on_event(Event::Artifact(text.to_string()));
                            }
                        }
                        _ => {}
                    }
                }
                link_up.store(false, Ordering::SeqCst);
                core_connected.store(false, Ordering::SeqCst);
            }
            std::thread::sleep(Duration::from_secs(1));
        })
        .expect("starting the link");
}

/// Asks the voice core to start listening, as the Command Center's mic button does.
pub fn listen(port: u16) -> Result<(), String> {
    let (mut socket, _) = tungstenite::connect(url(port)).map_err(|e| e.to_string())?;
    socket.send(Message::Text(r#"{"type":"listen"}"#.into())).map_err(|e| e.to_string())?;
    let _ = socket.close(None);
    // Let the close finish so the brain sees the message before the socket goes.
    for _ in 0..5 {
        if socket.read().is_err() {
            break;
        }
    }
    Ok(())
}
