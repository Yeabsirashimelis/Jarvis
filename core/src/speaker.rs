//! Speech output: sentences are synthesized by a long-running Piper process
//! and its raw PCM is streamed straight into the audio device.

use std::io::{BufWriter, Read, Write};
use std::num::NonZero;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;

use anyhow::{Context, anyhow};
use rodio::Player;
use rodio::buffer::SamplesBuffer;

use crate::level::{Level, LevelMeter};
use crate::paths;
use crate::voices::Voice;

/// About 50 ms of audio at Piper's usual 22.05 kHz.
const READ_CHUNK_SAMPLES: usize = 1102;

/// A voice resolved to the files and settings Piper needs.
struct VoiceSpec {
    model: PathBuf,
    speaker: Option<u32>,
    sample_rate: u32,
}

impl VoiceSpec {
    fn resolve(voice: &Voice) -> anyhow::Result<Self> {
        let model = paths::models_dir().join(voice.model);
        if !model.exists() {
            return Err(anyhow!(
                "voice {} not found at {} (run scripts/setup-piper.ps1)",
                voice.name,
                model.display()
            ));
        }
        let sample_rate = voice_sample_rate(&model)?;
        Ok(Self {
            model,
            speaker: voice.speaker,
            sample_rate,
        })
    }
}

enum Request {
    Say(String),
    Stop,
    Chime,
    SetVoice(VoiceSpec),
}

pub struct Speaker {
    tx: mpsc::Sender<Request>,
    player: Arc<Player>,
    level: Level,
}

impl Speaker {
    pub fn start(voice: &Voice) -> anyhow::Result<Self> {
        let binary = paths::piper_binary();
        if !binary.exists() {
            return Err(anyhow!(
                "Piper not found at {} (run scripts/setup-piper.ps1)",
                binary.display()
            ));
        }
        let spec = VoiceSpec::resolve(voice)?;

        let (tx, rx) = mpsc::channel();
        let (ready_tx, ready_rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("speaker".into())
            .spawn(move || match Worker::new(binary, spec) {
                Ok(mut worker) => {
                    let _ = ready_tx.send(Ok((worker.player.clone(), worker.level.clone())));
                    worker.run(rx);
                }
                Err(err) => {
                    let _ = ready_tx.send(Err(err));
                }
            })?;
        let (player, level) = ready_rx.recv().context("speaker thread exited")??;
        Ok(Self { tx, player, level })
    }

    pub fn say(&self, text: &str) {
        // Piper reads one utterance per line.
        let line = text.replace(['\r', '\n'], " ");
        let _ = self.tx.send(Request::Say(line));
    }

    pub fn stop(&self) {
        let _ = self.tx.send(Request::Stop);
    }

    /// Switches voice, dropping anything still queued in the old one.
    pub fn set_voice(&self, voice: &Voice) -> anyhow::Result<()> {
        let spec = VoiceSpec::resolve(voice)?;
        let _ = self.tx.send(Request::SetVoice(spec));
        Ok(())
    }

    /// True when no audio is queued or playing. Piper may still be
    /// synthesising the next sentence, so callers should see this hold for a
    /// moment before treating speech as finished.
    pub fn is_quiet(&self) -> bool {
        self.player.empty()
    }

    /// Loudness of what is playing right now, 0 when silent.
    pub fn level(&self) -> f32 {
        if self.player.empty() {
            0.0
        } else {
            self.level.get()
        }
    }

    /// Short acknowledgement tone played when the wake word is heard.
    pub fn chime(&self) {
        let _ = self.tx.send(Request::Chime);
    }
}

struct Worker {
    binary: PathBuf,
    voice: VoiceSpec,
    // Keeps the output device open.
    _device: rodio::MixerDeviceSink,
    player: Arc<Player>,
    level: Level,
    /// Bumped on stop so audio from a killed Piper process is discarded.
    generation: Arc<AtomicU64>,
    piper: Option<(Child, BufWriter<ChildStdin>)>,
}

impl Worker {
    fn new(binary: PathBuf, voice: VoiceSpec) -> anyhow::Result<Self> {
        let device =
            rodio::DeviceSinkBuilder::open_default_sink().context("opening audio output")?;
        let player = Arc::new(Player::connect_new(device.mixer()));
        let mut worker = Self {
            binary,
            voice,
            _device: device,
            player,
            level: Level::default(),
            generation: Arc::new(AtomicU64::new(0)),
            piper: None,
        };
        worker.spawn_piper()?;
        Ok(worker)
    }

    fn run(&mut self, rx: mpsc::Receiver<Request>) {
        while let Ok(cmd) = rx.recv() {
            match cmd {
                Request::Say(text) => {
                    if let Err(err) = self.write_line(&text) {
                        eprintln!("speech failed: {err:#}\r");
                    }
                }
                Request::Stop => self.stop(),
                Request::Chime => self.player.append(chime(CHIME_RATE)),
                Request::SetVoice(voice) => {
                    self.voice = voice;
                    self.stop();
                }
            }
        }
        self.kill_piper();
    }

    fn write_line(&mut self, text: &str) -> anyhow::Result<()> {
        if self.piper.is_none() {
            self.spawn_piper()?;
        }
        let (_, stdin) = self.piper.as_mut().unwrap();
        let result = writeln!(stdin, "{text}").and_then(|_| stdin.flush());
        if result.is_err() {
            // Piper died; restart it and retry once.
            self.kill_piper();
            self.spawn_piper()?;
            let (_, stdin) = self.piper.as_mut().unwrap();
            writeln!(stdin, "{text}")?;
            stdin.flush()?;
        }
        Ok(())
    }

    fn stop(&mut self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.player.clear();
        self.player.play();
        // Piper may still be synthesizing queued lines; restarting is the only
        // way to drop them. Start the replacement now so the next reply is warm.
        self.kill_piper();
        if let Err(err) = self.spawn_piper() {
            eprintln!("restarting Piper failed: {err:#}\r");
        }
    }

    fn spawn_piper(&mut self) -> anyhow::Result<()> {
        let mut command = Command::new(&self.binary);
        command
            .arg("--model")
            .arg(&self.voice.model)
            .arg("--output-raw");
        if let Some(speaker) = self.voice.speaker {
            command.arg("--speaker").arg(speaker.to_string());
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .with_context(|| format!("starting {}", self.binary.display()))?;

        let stdin = BufWriter::new(child.stdin.take().unwrap());
        let mut stdout = child.stdout.take().unwrap();
        let player = self.player.clone();
        let level = self.level.clone();
        let generation = self.generation.clone();
        let mine = generation.load(Ordering::SeqCst);
        let rate = NonZero::new(self.voice.sample_rate).unwrap();
        let mono = NonZero::new(1u16).unwrap();

        std::thread::Builder::new()
            .name("piper-reader".into())
            .spawn(move || {
                let mut buf = vec![0u8; READ_CHUNK_SAMPLES * 2];
                let mut carry: Option<u8> = None;
                loop {
                    let n = match stdout.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    if generation.load(Ordering::SeqCst) != mine {
                        break;
                    }

                    // Reads can split a 16-bit sample; carry the odd byte over.
                    let mut bytes: Vec<u8> = carry.take().into_iter().collect();
                    bytes.extend_from_slice(&buf[..n]);
                    if bytes.len() % 2 == 1 {
                        carry = bytes.pop();
                    }
                    let samples: Vec<f32> = bytes
                        .chunks_exact(2)
                        .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / i16::MAX as f32)
                        .collect();
                    player.append(LevelMeter::new(
                        SamplesBuffer::new(mono, rate, samples),
                        level.clone(),
                    ));
                }
            })?;

        self.piper = Some((child, stdin));
        Ok(())
    }

    fn kill_piper(&mut self) {
        if let Some((mut child, _)) = self.piper.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

const CHIME_RATE: u32 = 24_000;

/// Two quick ascending tones with soft edges so they don't click.
fn chime(rate: u32) -> SamplesBuffer {
    let mut samples = Vec::new();
    for (freq, ms) in [(880.0f32, 70u32), (1320.0, 90)] {
        let n = (rate * ms / 1000) as usize;
        let fade = n / 6;
        for i in 0..n {
            let t = i as f32 / rate as f32;
            let edge = (i.min(n - 1 - i) as f32 / fade as f32).min(1.0);
            samples.push((t * freq * std::f32::consts::TAU).sin() * 0.18 * edge);
        }
    }
    SamplesBuffer::new(
        NonZero::new(1u16).unwrap(),
        NonZero::new(rate).unwrap(),
        samples,
    )
}

fn voice_sample_rate(voice: &Path) -> anyhow::Result<u32> {
    let mut json_path = voice.as_os_str().to_owned();
    json_path.push(".json");
    let text = std::fs::read_to_string(&json_path)
        .with_context(|| format!("reading {}", Path::new(&json_path).display()))?;
    let value: serde_json::Value = serde_json::from_str(&text)?;
    value["audio"]["sample_rate"]
        .as_u64()
        .map(|r| r as u32)
        .ok_or_else(|| anyhow!("voice config has no audio.sample_rate"))
}
