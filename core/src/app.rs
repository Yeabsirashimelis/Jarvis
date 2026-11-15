//! Main event loop: keyboard, listener and brain messages.

use std::sync::mpsc as std_mpsc;
use std::time::{Duration, Instant};

use tokio::sync::mpsc;

use crate::brain::{BrainLink, Incoming, Outgoing};
use crate::keyboard::Key;
use crate::level::Level;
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

/// After a reply, how long the speaker must stay silent before listening again.
const QUIET_BEFORE_FOLLOW_UP: Duration = Duration::from_millis(500);
/// Give up on a follow-up if the reply never actually plays.
const MAX_WAIT_FOR_PLAYBACK: Duration = Duration::from_secs(20);
/// Output louder than this counts as Jarvis actually talking.
const AUDIBLE_LEVEL: f32 = 0.002;

#[derive(Debug, PartialEq)]
enum Gate {
    Wait,
    Open,
    GiveUp,
}

/// What the speaker is doing at one moment.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Output {
    /// Nothing queued or playing.
    Quiet,
    /// Audio is queued but inaudible, e.g. a near-silent lead-in from Piper.
    Silent,
    Audible,
}

/// Decides when to listen for a reply after Jarvis speaks. The window opens
/// only once her audio has actually played and then stayed quiet: the voice
/// engine can take a second to start, and listening during that silence
/// would record her own reply and answer it. Piper sometimes queues a
/// near-silent chunk first, so only audible output counts as playback.
struct FollowUpGate {
    created: Instant,
    heard_playback: bool,
    quiet_since: Option<Instant>,
}

impl FollowUpGate {
    fn new(now: Instant) -> Self {
        Self {
            created: now,
            heard_playback: false,
            quiet_since: None,
        }
    }

    fn poll(&mut self, now: Instant, output: Output) -> Gate {
        if output != Output::Quiet {
            self.heard_playback |= output == Output::Audible;
            self.quiet_since = None;
            return Gate::Wait;
        }
        if !self.heard_playback {
            return if now.duration_since(self.created) >= MAX_WAIT_FOR_PLAYBACK {
                Gate::GiveUp
            } else {
                Gate::Wait
            };
        }
        let since = *self.quiet_since.get_or_insert(now);
        if now.duration_since(since) >= QUIET_BEFORE_FOLLOW_UP {
            Gate::Open
        } else {
            Gate::Wait
        }
    }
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
    /// The trigger of the capture in progress.
    trigger: Trigger,
    /// Whether Jarvis said anything this turn (music starts in silence).
    spoke: bool,
    follow_up: Option<FollowUpGate>,
    mic_level: Level,
    /// Whether the last level update sent was non-zero, so one zero follows it.
    levels_active: bool,
}

impl App {
    pub fn new(
        listener: std_mpsc::Sender<listener::Command>,
        speaker: Option<Speaker>,
        voice: usize,
        link: BrainLink,
        mic_level: Level,
    ) -> Self {
        Self {
            mic_level,
            levels_active: false,
            voice,
            listener,
            speaker,
            link,
            turn: 0,
            capturing: false,
            connected: false,
            trigger: Trigger::Manual,
            spoke: false,
            follow_up: None,
        }
    }

    pub async fn run(
        mut self,
        mut keys: mpsc::UnboundedReceiver<Key>,
        mut events: mpsc::UnboundedReceiver<listener::Event>,
    ) -> anyhow::Result<()> {
        // About 14 updates a second: smooth enough for the Command Center core.
        let mut tick = tokio::time::interval(Duration::from_millis(70));
        loop {
            tokio::select! {
                _ = tick.tick() => {
                    self.check_follow_up();
                    self.send_levels();
                }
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
                self.follow_up = None;
                if trigger != Trigger::FollowUp {
                    // Barge-in: talking over Jarvis cuts it off immediately.
                    self.stop_speaking();
                    self.send(CoreMessage::Interrupt);
                }
                self.turn += 1;
                self.send(CoreMessage::UtteranceStart { turn: self.turn });
                self.capturing = true;
                self.trigger = trigger;
                self.spoke = false;
                match trigger {
                    Trigger::WakeWord => {
                        if let Some(speaker) = &self.speaker {
                            speaker.chime();
                        }
                        out!("yes? (listening...)");
                    }
                    Trigger::Manual => out!("listening..."),
                    Trigger::FollowUp => out!("listening for your reply..."),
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
                    // Let the brain (and the Command Center) know nobody spoke.
                    self.send(CoreMessage::UtteranceCancel { turn: self.turn });
                    if self.trigger == Trigger::FollowUp {
                        out!("(say \"hey jarvis\" when you need me)");
                    } else {
                        out!("(didn't hear anything)");
                    }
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
                self.spoke = true;
                out!("jarvis: {text}");
                if let Some(speaker) = &self.speaker {
                    speaker.say(&text);
                }
            }
            BrainMessage::Stop => self.stop_speaking(),
            BrainMessage::Listen if !self.capturing => {
                let _ = self.listener.send(listener::Command::Start);
            }
            BrainMessage::Listen => {}
            // A spoken question invites an answer: listen again once it has been said.
            // Replies that only started music stay silent, so lyrics aren't taken
            // for a request.
            BrainMessage::ReplyEnd { turn, listen }
                if turn == self.turn && listen && self.spoke && self.speaker.is_some() =>
            {
                self.follow_up = Some(FollowUpGate::new(Instant::now()));
            }
            BrainMessage::ReplyEnd { .. } => {}
            BrainMessage::Error { message } => out!("error: {message}"),
            // Anything else belongs to a turn that was superseded.
            _ => {}
        }
    }

    /// Streams loudness to the brain while the user is being listened to or
    /// Jarvis is speaking, so the Command Center can react to both voices.
    fn send_levels(&mut self) {
        if !self.connected {
            return;
        }
        let mic = if self.capturing {
            self.mic_level.get()
        } else {
            0.0
        };
        let voice = self.speaker.as_ref().map_or(0.0, |s| s.level());
        let active = mic > 0.0005 || voice > 0.0005;
        if active || self.levels_active {
            self.send(CoreMessage::Level { mic, voice });
        }
        self.levels_active = active;
    }

    /// Opens the follow-up window once Jarvis has been quiet for a moment.
    fn check_follow_up(&mut self) {
        let Some(gate) = &mut self.follow_up else {
            return;
        };
        if self.capturing || !self.connected {
            self.follow_up = None;
            return;
        }
        let output = match &self.speaker {
            None => Output::Quiet,
            Some(s) if s.is_quiet() => Output::Quiet,
            Some(s) if s.level() > AUDIBLE_LEVEL => Output::Audible,
            Some(_) => Output::Silent,
        };
        match gate.poll(Instant::now(), output) {
            Gate::Wait => {}
            Gate::GiveUp => self.follow_up = None,
            Gate::Open => {
                self.follow_up = None;
                let _ = self.listener.send(listener::Command::FollowUp);
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    const MS: fn(u64) -> Duration = Duration::from_millis;

    #[test]
    fn waits_through_silence_before_the_reply_starts_playing() {
        let t0 = Instant::now();
        let mut gate = FollowUpGate::new(t0);
        // The voice engine is still loading: silent for two seconds.
        for ms in (0..2000).step_by(100) {
            assert_eq!(gate.poll(t0 + MS(ms), Output::Quiet), Gate::Wait);
        }
    }

    #[test]
    fn opens_after_playback_ends_and_stays_quiet() {
        let t0 = Instant::now();
        let mut gate = FollowUpGate::new(t0);
        assert_eq!(gate.poll(t0 + MS(800), Output::Audible), Gate::Wait); // speaking
        assert_eq!(gate.poll(t0 + MS(3000), Output::Quiet), Gate::Wait); // just finished
        assert_eq!(gate.poll(t0 + MS(3300), Output::Quiet), Gate::Wait);
        assert_eq!(gate.poll(t0 + MS(3500), Output::Quiet), Gate::Open);
    }

    #[test]
    fn a_pause_between_sentences_restarts_the_wait() {
        let t0 = Instant::now();
        let mut gate = FollowUpGate::new(t0);
        gate.poll(t0, Output::Audible);
        assert_eq!(gate.poll(t0 + MS(1000), Output::Quiet), Gate::Wait);
        assert_eq!(gate.poll(t0 + MS(1300), Output::Audible), Gate::Wait); // next sentence
        assert_eq!(gate.poll(t0 + MS(2000), Output::Quiet), Gate::Wait);
        assert_eq!(gate.poll(t0 + MS(2500), Output::Quiet), Gate::Open);
    }

    #[test]
    fn a_silent_lead_in_does_not_count_as_speech() {
        let t0 = Instant::now();
        let mut gate = FollowUpGate::new(t0);
        assert_eq!(gate.poll(t0 + MS(70), Output::Silent), Gate::Wait);
        // Piper is still synthesising the first sentence.
        for ms in (140..1000).step_by(70) {
            assert_eq!(gate.poll(t0 + MS(ms), Output::Quiet), Gate::Wait);
        }
        assert_eq!(gate.poll(t0 + MS(1000), Output::Audible), Gate::Wait);
        assert_eq!(gate.poll(t0 + MS(4000), Output::Quiet), Gate::Wait);
        assert_eq!(gate.poll(t0 + MS(4500), Output::Quiet), Gate::Open);
    }

    #[test]
    fn gives_up_if_nothing_ever_plays() {
        let t0 = Instant::now();
        let mut gate = FollowUpGate::new(t0);
        assert_eq!(
            gate.poll(t0 + MAX_WAIT_FOR_PLAYBACK, Output::Quiet),
            Gate::GiveUp
        );
    }
}
