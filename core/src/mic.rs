//! Microphone capture. Audio is converted to 16 kHz mono PCM16 on the capture
//! thread and only forwarded while `recording` is set.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, anyhow};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample, SampleFormat, SizedSample};
use tokio::sync::mpsc;

use crate::resample::{Resampler, downmix, to_pcm16};

pub const TARGET_RATE: u32 = 16_000;

pub enum MicEvent {
    Audio(Vec<u8>),
    /// Sent from the capture thread once recording stops, after the final
    /// audio chunk, so the receiver knows the utterance is complete.
    Stopped,
}

pub struct Microphone {
    recording: Arc<AtomicBool>,
    pub name: String,
    pub native_rate: u32,
}

impl Microphone {
    /// Opens the default input device. Events are sent on `tx`.
    pub fn open(tx: mpsc::UnboundedSender<MicEvent>) -> anyhow::Result<Self> {
        let recording = Arc::new(AtomicBool::new(false));
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();

        // cpal streams are not Send on every platform, so the stream lives on
        // its own thread for the lifetime of the process.
        let flag = recording.clone();
        std::thread::Builder::new()
            .name("mic".into())
            .spawn(move || match build_stream(flag, tx) {
                Ok((stream, name, rate)) => {
                    let _ = ready_tx.send(Ok((name, rate)));
                    let _keep_alive = stream;
                    loop {
                        std::thread::park();
                    }
                }
                Err(err) => {
                    let _ = ready_tx.send(Err(err));
                }
            })?;

        let (name, native_rate) = ready_rx.recv().context("mic thread exited")??;
        Ok(Self { recording, name, native_rate })
    }

    pub fn set_recording(&self, on: bool) {
        self.recording.store(on, Ordering::SeqCst);
    }
}

fn build_stream(
    recording: Arc<AtomicBool>,
    tx: mpsc::UnboundedSender<MicEvent>,
) -> anyhow::Result<(cpal::Stream, String, u32)> {
    let device = cpal::default_host()
        .default_input_device()
        .ok_or_else(|| anyhow!("no microphone found"))?;
    let name = device.description().map(|d| d.name().to_string()).unwrap_or_else(|_| "unknown".into());
    let supported = device.default_input_config().context("reading microphone config")?;
    let rate = supported.sample_rate();
    let config = supported.config();

    let stream = match supported.sample_format() {
        SampleFormat::F32 => build::<f32>(&device, config, recording, tx)?,
        SampleFormat::I16 => build::<i16>(&device, config, recording, tx)?,
        SampleFormat::U16 => build::<u16>(&device, config, recording, tx)?,
        SampleFormat::I32 => build::<i32>(&device, config, recording, tx)?,
        other => return Err(anyhow!("unsupported microphone sample format {other:?}")),
    };
    stream.play().context("starting microphone")?;
    Ok((stream, name, rate))
}

fn build<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    recording: Arc<AtomicBool>,
    tx: mpsc::UnboundedSender<MicEvent>,
) -> anyhow::Result<cpal::Stream>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = config.channels as usize;
    let mut resampler = Resampler::new(config.sample_rate, TARGET_RATE);
    let mut floats = Vec::new();
    let mut mono = Vec::new();
    let mut resampled = Vec::new();
    let mut was_recording = false;

    let stream = device.build_input_stream::<T, _, _>(
        config,
        move |data: &[T], _| {
            let on = recording.load(Ordering::Relaxed);
            if !on {
                if was_recording {
                    let _ = tx.send(MicEvent::Stopped);
                    was_recording = false;
                }
                return;
            }
            if !was_recording {
                // Fresh utterance: don't interpolate against stale audio.
                resampler.reset();
                was_recording = true;
            }

            floats.clear();
            floats.extend(data.iter().map(|&s| f32::from_sample(s)));
            mono.clear();
            downmix(&floats, channels, &mut mono);
            resampled.clear();
            resampler.process(&mono, &mut resampled);

            let mut pcm = Vec::with_capacity(resampled.len() * 2);
            to_pcm16(&resampled, &mut pcm);
            let _ = tx.send(MicEvent::Audio(pcm));
        },
        |err| {
            // WASAPI reports an overrun when capture starts; it is harmless.
            if err.kind() != cpal::ErrorKind::Xrun {
                eprintln!("microphone error: {err}");
            }
        },
        None,
    )?;
    Ok(stream)
}
