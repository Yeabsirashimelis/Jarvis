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
    /// Loudest sample seen in the current utterance.
    peak: i16,
}

impl App {
    pub fn new(mic: Microphone, speaker: Option<Speaker>, link: BrainLink) -> Self {
        Self { mic, speaker, link, turn: 0, recording: false, connected: false, peak: 0 }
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
        self.peak = 0;
        out!("listening...");
    }

    fn on_mic(&mut self, event: MicEvent) {
        match event {
            MicEvent::Audio(pcm) => {
                self.peak = self.peak.max(peak(&pcm));
                let _ = self.link.tx.send(Outgoing::Audio(pcm));
            }
            MicEvent::Stopped => {
                if self.peak == 0 {
                    out!("warning: the microphone sent pure silence. It may be muted in hardware (check the mic-mute key).");
                }
                self.send(CoreMessage::UtteranceEnd { turn: self.turn });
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
            BrainMessage::NoSpeech { turn } if turn == self.turn => out!("(didn't catch that, press SPACE to try again)"),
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

fn peak(pcm: &[u8]) -> i16 {
    pcm.chunks_exact(2)
        .map(|b| i16::from_le_bytes([b[0], b[1]]).saturating_abs())
        .max()
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::peak;

    #[test]
    fn peak_of_silence_is_zero() {
        assert_eq!(peak(&[0, 0, 0, 0]), 0);
    }

    #[test]
    fn peak_handles_negative_extremes() {
        let samples: Vec<u8> = [100i16, i16::MIN, -5].iter().flat_map(|s| s.to_le_bytes()).collect();
        assert_eq!(peak(&samples), i16::MAX);
    }
}
