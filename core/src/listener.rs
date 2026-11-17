//! Always-on listening. Watches the microphone stream for the wake word and,
//! once a capture starts, uses voice activity detection to find where the
//! utterance ends. Runs on its own thread because model inference blocks.

use std::sync::mpsc;

use anyhow::Context;
use tokio::sync::mpsc as tokio_mpsc;

use crate::endpoint::{Decision, EndpointConfig, Endpointer};
use crate::level::{Level, rms};
use crate::paths;
use crate::resample::to_pcm16;
use crate::vad::{self, Vad};
use crate::wakeword::WakeWord;

const WAKE_THRESHOLD: f32 = 0.5;
const WAKE_MODEL: &str = "hey_jarvis_v0.1.onnx";

pub enum Command {
    /// Start capturing now (push-to-talk).
    Start,
    /// End the current capture early.
    Stop,
    /// Listen briefly for a reply, giving up quickly if nobody speaks.
    FollowUp,
}

/// How long a follow-up window waits for the user to start talking.
const FOLLOW_UP_TIMEOUT_MS: u32 = 8_000;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Trigger {
    WakeWord,
    Manual,
    /// Listening for an answer right after Jarvis spoke, without the wake word.
    FollowUp,
}

pub enum Event {
    Started(Trigger),
    /// 16 kHz PCM16 audio belonging to the current capture.
    Audio(Vec<u8>),
    Ended {
        had_speech: bool,
        /// Every sample was exactly zero: the mic is muted somewhere.
        silent_mic: bool,
    },
}

pub struct Listener {
    pub commands: mpsc::Sender<Command>,
    /// Loudness of the latest microphone block.
    pub mic_level: Level,
    pub wake_word_enabled: bool,
}

pub fn spawn(
    audio: mpsc::Receiver<Vec<f32>>,
    events: tokio_mpsc::UnboundedSender<Event>,
) -> anyhow::Result<Listener> {
    let (cmd_tx, cmd_rx) = mpsc::channel();
    let mic_level = Level::default();
    let worker_level = mic_level.clone();
    let (ready_tx, ready_rx) = mpsc::channel();

    std::thread::Builder::new()
        .name("listener".into())
        .spawn(move || {
            let setup = || -> anyhow::Result<(Vad, Option<WakeWord>)> {
                let env = ort::init().build().context("starting ONNX Runtime")?;
                let dir = paths::models_dir();
                let vad = Vad::load(&env, &dir.join("silero_vad.onnx"))
                    .context("voice activity model missing; run scripts/setup-listening.ps1")?;
                let wake = match WakeWord::load(&env, &dir, WAKE_MODEL) {
                    Ok(w) => Some(w),
                    Err(err) => {
                        eprintln!("wake word disabled: {err:#}");
                        None
                    }
                };
                Ok((vad, wake))
            };
            match setup() {
                Ok((vad, wake)) => {
                    let _ = ready_tx.send(Ok(wake.is_some()));
                    Worker::new(vad, wake, events, worker_level).run(audio, cmd_rx);
                }
                Err(err) => {
                    let _ = ready_tx.send(Err(err));
                }
            }
        })?;

    let wake_word_enabled = ready_rx.recv().context("listener thread exited")??;
    Ok(Listener {
        commands: cmd_tx,
        mic_level,
        wake_word_enabled,
    })
}

struct Capture {
    endpointer: Endpointer,
    peak: f32,
}

struct Worker {
    vad: Vad,
    wake: Option<WakeWord>,
    events: tokio_mpsc::UnboundedSender<Event>,
    capture: Option<Capture>,
    /// Audio not yet consumed by the VAD, which needs whole 512-sample frames.
    vad_pending: Vec<f32>,
    level: Level,
}

impl Worker {
    fn new(
        vad: Vad,
        wake: Option<WakeWord>,
        events: tokio_mpsc::UnboundedSender<Event>,
        level: Level,
    ) -> Self {
        Self {
            vad,
            wake,
            events,
            capture: None,
            vad_pending: Vec::new(),
            level,
        }
    }

    fn run(&mut self, audio: mpsc::Receiver<Vec<f32>>, commands: mpsc::Receiver<Command>) {
        while let Ok(block) = audio.recv() {
            while let Ok(cmd) = commands.try_recv() {
                match cmd {
                    Command::Start if self.capture.is_none() => self.start(Trigger::Manual),
                    Command::FollowUp if self.capture.is_none() => self.start(Trigger::FollowUp),
                    Command::Stop if self.capture.is_some() => self.end(true),
                    _ => {}
                }
            }
            if let Err(err) = self.process(&block) {
                eprintln!("listener error: {err:#}\r");
            }
        }
    }

    fn process(&mut self, block: &[f32]) -> anyhow::Result<()> {
        self.level.set(rms(block));
        if let Some(wake) = &mut self.wake {
            let samples: Vec<i16> = block
                .iter()
                .map(|&s| (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16)
                .collect();
            let score = wake.push(&samples)?;
            if self.capture.is_none() && score.is_some_and(|s| s >= WAKE_THRESHOLD) {
                self.start(Trigger::WakeWord);
                // The wake word itself is not part of the request.
                return Ok(());
            }
        }

        let Some(capture) = &mut self.capture else {
            return Ok(());
        };
        capture.peak = block.iter().fold(capture.peak, |p, s| p.max(s.abs()));
        let mut pcm = Vec::with_capacity(block.len() * 2);
        to_pcm16(block, &mut pcm);
        let _ = self.events.send(Event::Audio(pcm));

        self.vad_pending.extend_from_slice(block);
        let mut consumed = 0;
        let mut decision = Decision::Continue;
        for frame in self.vad_pending.chunks_exact(vad::FRAME) {
            consumed += vad::FRAME;
            decision = capture.endpointer.push(self.vad.process(frame)?);
            if decision != Decision::Continue {
                break;
            }
        }
        self.vad_pending.drain(..consumed);

        if let Decision::End { had_speech } = decision {
            self.end(had_speech);
        }
        Ok(())
    }

    fn start(&mut self, trigger: Trigger) {
        self.vad.reset();
        self.vad_pending.clear();
        let mut config = EndpointConfig::default();
        if trigger == Trigger::FollowUp {
            config.no_speech_timeout_ms = FOLLOW_UP_TIMEOUT_MS;
        }
        self.capture = Some(Capture {
            endpointer: Endpointer::new(config),
            peak: 0.0,
        });
        let _ = self.events.send(Event::Started(trigger));
    }

    fn end(&mut self, had_speech: bool) {
        let Some(capture) = self.capture.take() else {
            return;
        };
        // Start fresh so the tail of this request can't re-trigger the wake word.
        if let Some(wake) = &mut self.wake {
            wake.reset();
        }
        let _ = self.events.send(Event::Ended {
            had_speech,
            silent_mic: capture.peak == 0.0,
        });
    }
}
