//! Main event loop: keyboard, listener and brain messages.

use std::sync::mpsc as std_mpsc;

use tokio::sync::mpsc;

use crate::brain::{BrainLink, Incoming, Outgoing};
use crate::keyboard::Key;
use crate::listener::{self, Trigger};
use crate::protocol::{BrainMessage, CoreMessage};
use crate::speaker::Speaker;
use crate::voices::VOICES;

/// println! that works while the terminal is in raw mode.
macro_rules! out {
    ($($arg:tt)*) => {{
        print!($($arg)*);
        print!("\r\n");
    }};
}

pub struct App {
    listener: std_mpsc::Sender<listener::Command>,
    speaker: Option<Speaker>,
    /// Index into `VOICES`.
    voice: usize,
    link: BrainLink,
    turn: u64,
    capturing: bool,
    connected: bool,
}

impl App {
    pub fn new(
        listener: std_mpsc::Sender<listener::Command>,
        speaker: Option<Speaker>,
        voice: usize,
        link: BrainLink,
    ) -> Self {
        Self {
            voice,
            listener,
            speaker,
            link,
            turn: 0,
            capturing: false,
            connected: false,
        }
    }

    pub async fn run(
        mut self,
        mut keys: mpsc::UnboundedReceiver<Key>,
        mut events: mpsc::UnboundedReceiver<listener::Event>,
    ) -> anyhow::Result<()> {
        loop {
            tokio::select! {
                Some(key) = keys.recv() => match key {
                    Key::Talk => self.on_talk_key(),
                    Key::NextVoice => self.next_voice(),
                    Key::Quit => break,
                },
                Some(event) = events.recv() => self.on_listener(event),
                Some(event) = self.link.rx.recv() => self.on_brain(event),
            }
        }
        Ok(())
    }

    fn on_talk_key(&mut self) {
        let cmd = if self.capturing {
            listener::Command::Stop
        } else {
            listener::Command::Start
        };
        let _ = self.listener.send(cmd);
    }

    fn next_voice(&mut self) {
        let Some(speaker) = &self.speaker else { return };
        let next = (self.voice + 1) % VOICES.len();
        let voice = &VOICES[next];
        match speaker.set_voice(voice) {
            Ok(()) => {
                self.voice = next;
                out!("voice: {}", voice.label);
                speaker.say(&format!("Voice changed. {} at your service.", voice.label));
            }
            Err(err) => out!("can't switch to {}: {err:#}", voice.label),
        }
    }

    fn on_listener(&mut self, event: listener::Event) {
        match event {
            listener::Event::Started(trigger) => {
                if !self.connected {
                    out!("brain is not connected yet");
                    let _ = self.listener.send(listener::Command::Stop);
                    return;
                }
                // Barge-in: talking over Jarvis cuts it off immediately.
                self.stop_speaking();
                self.send(CoreMessage::Interrupt);
                self.turn += 1;
                self.send(CoreMessage::UtteranceStart { turn: self.turn });
                self.capturing = true;
                match trigger {
                    Trigger::WakeWord => {
                        if let Some(speaker) = &self.speaker {
                            speaker.chime();
                        }
                        out!("yes? (listening...)");
                    }
                    Trigger::Manual => out!("listening..."),
                }
            }
            listener::Event::Audio(pcm) => {
                if self.capturing {
                    let _ = self.link.tx.send(Outgoing::Audio(pcm));
                }
            }
            listener::Event::Ended {
                had_speech,
                silent_mic,
            } => {
                if !self.capturing {
                    return;
                }
                self.capturing = false;
                if silent_mic {
                    out!(
                        "warning: the microphone sent pure silence. It may be muted in hardware (check the mic-mute key)."
                    );
                }
                if had_speech {
                    self.send(CoreMessage::UtteranceEnd { turn: self.turn });
                    out!("thinking...");
                } else {
                    out!("(didn't hear anything)");
                }
            }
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
                if self.capturing {
                    self.capturing = false;
                    let _ = self.listener.send(listener::Command::Stop);
                }
                out!("brain disconnected, reconnecting...");
            }
            Incoming::Message(msg) => self.on_message(msg),
        }
    }

    fn on_message(&mut self, msg: BrainMessage) {
        match msg {
            BrainMessage::Transcript { turn, text } if turn == self.turn => out!("you: {text}"),
            BrainMessage::NoSpeech { turn } if turn == self.turn => out!("(didn't catch that)"),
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
