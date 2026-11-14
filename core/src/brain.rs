//! WebSocket link to the brain. Reconnects automatically so the brain can be
//! restarted during development without restarting the core.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio_tungstenite::{connect_async, tungstenite::Message};

use crate::protocol::{BrainMessage, CoreMessage, PROTOCOL_VERSION};

pub enum Outgoing {
    Control(CoreMessage),
    Audio(Vec<u8>),
}

pub enum Incoming {
    Connected,
    Disconnected,
    Message(BrainMessage),
}

pub struct BrainLink {
    pub tx: mpsc::UnboundedSender<Outgoing>,
    pub rx: mpsc::UnboundedReceiver<Incoming>,
}

pub fn spawn(url: String) -> BrainLink {
    let (out_tx, out_rx) = mpsc::unbounded_channel();
    let (in_tx, in_rx) = mpsc::unbounded_channel();
    tokio::spawn(run(url, out_rx, in_tx));
    BrainLink {
        tx: out_tx,
        rx: in_rx,
    }
}

async fn run(
    url: String,
    mut out_rx: mpsc::UnboundedReceiver<Outgoing>,
    in_tx: mpsc::UnboundedSender<Incoming>,
) {
    let mut backoff = Duration::from_millis(250);

    loop {
        let ws = match connect_async(url.as_str()).await {
            Ok((ws, _)) => ws,
            Err(_) => {
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(5));
                continue;
            }
        };
        backoff = Duration::from_millis(250);

        // Anything queued while offline belongs to a turn the brain never saw.
        while out_rx.try_recv().is_ok() {}

        let (mut sink, mut stream) = ws.split();
        let hello = serde_json::to_string(&CoreMessage::Hello {
            version: PROTOCOL_VERSION,
        })
        .unwrap();
        if sink.send(Message::text(hello)).await.is_err() {
            continue;
        }
        let _ = in_tx.send(Incoming::Connected);

        loop {
            tokio::select! {
                outgoing = out_rx.recv() => {
                    let Some(outgoing) = outgoing else { return };
                    let frame = match outgoing {
                        Outgoing::Control(msg) => Message::text(serde_json::to_string(&msg).unwrap()),
                        Outgoing::Audio(bytes) => Message::binary(bytes),
                    };
                    if sink.send(frame).await.is_err() {
                        break;
                    }
                }
                incoming = stream.next() => {
                    match incoming {
                        Some(Ok(Message::Text(text))) => {
                            match serde_json::from_str::<BrainMessage>(&text) {
                                Ok(msg) => { let _ = in_tx.send(Incoming::Message(msg)); }
                                Err(err) => eprintln!("ignoring malformed message from brain: {err}"),
                            }
                        }
                        Some(Ok(_)) => {}
                        Some(Err(_)) | None => break,
                    }
                }
            }
        }

        let _ = in_tx.send(Incoming::Disconnected);
    }
}
