//! Main event loop: keyboard, microphone and brain messages.

use tokio::sync::mpsc;

use crate::brain::{BrainLink, Incoming, Outgoing};
use crate::keyboard::Key;
use crate::mic::{MicEvent, Microphone};
use crate::protocol::{BrainMessage, CoreMessage};
use crate::speaker::Speaker;

/// println! that works while the terminal is in raw mode.
macro_rules! out {
    ($($arg:tt)*) => {{
        print!($($arg)*);
        print!("\r\n");
    }};
}

pub struct App {
    mic: Microphone,
    speaker: Option<Speaker>,
    link: BrainLink,
    turn: u64,
    recording: bool,
    connected: bool,
}

impl App {
    pub fn new(mic: Microphone, speaker: Option<Speaker>, link: BrainLink) -> Self {
        Self { mic, speaker, link, turn: 0, recording: false, connected: false }
    }

    pub async fn run(
        mut self,
        mut keys: mpsc::UnboundedReceiver<Key>,
        mut mic_rx: mpsc::UnboundedReceiver<MicEvent>,
    ) -> anyhow::Result<()> {
        out!("press SPACE to talk, SPACE again to send, Q to quit");
        loop {
            tokio::select! {
                Some(key) = keys.recv() => match key {
                    Key::Talk => self.toggle_talk(),
                    Key::Quit => break,
                },
                Some(event) = mic_rx.recv() => self.on_mic(event),
                Some(event) = self.link.rx.recv() => self.on_brain(event),
            }
        }
        self.mic.set_recording(false);
        Ok(())
    }

    fn toggle_talk(&mut self) {
        if self.recording {
            // The utterance is closed when the mic thread confirms it stopped.
            self.mic.set_recording(false);
            self.recording = false;
            out!("thinking...");
            return;
        }
        if !self.connected {
            out!("brain is not connected yet");
            return;
        }

        // Barge-in: talking over Jarvis cuts it off immediately.
        self.stop_speaking();
        self.send(CoreMessage::Interrupt);
        self.turn += 1;
        self.send(CoreMessage::UtteranceStart { turn: self.turn });
        self.mic.set_recording(true);
        self.recording = true;
        out!("listening...");
    }

    fn on_mic(&mut self, event: MicEvent) {
        match event {
            MicEvent::Audio(pcm) => {
                let _ = self.link.tx.send(Outgoing::Audio(pcm));
            }
            MicEvent::Stopped => self.send(CoreMessage::UtteranceEnd { turn: self.turn }),
        }
    }

    fn on_brain(&mut self, event: Incoming) {
        match event {
            Incoming::Connected => {
                self.connected = true;
                out!("brain connected");
            }
            Incoming::Disconnected => {
                self.connected = false;
                if self.recording {
                    self.mic.set_recording(false);
                    self.recording = false;
                }
                out!("brain disconnected, reconnecting...");
            }
            Incoming::Message(msg) => self.on_message(msg),
        }
    }

    fn on_message(&mut self, msg: BrainMessage) {
        match msg {
            BrainMessage::Transcript { turn, text } if turn == self.turn => out!("you: {text}"),
            BrainMessage::Speak { turn, text } if turn == self.turn => {
                out!("jarvis: {text}");
                if let Some(speaker) = &self.speaker {
                    speaker.say(&text);
                }
            }
            BrainMessage::Stop => self.stop_speaking(),
            BrainMessage::ReplyEnd { .. } => {}
            BrainMessage::Error { message } => out!("error: {message}"),
            // Anything else belongs to a turn that was superseded.
            _ => {}
        }
    }

    fn stop_speaking(&self) {
        if let Some(speaker) = &self.speaker {
            speaker.stop();
        }
    }

    fn send(&self, msg: CoreMessage) {
        let _ = self.link.tx.send(Outgoing::Control(msg));
    }
}
