//! Microphone capture. Audio is converted to 16 kHz mono on the capture
//! thread and streamed continuously to the listener.

use std::sync::mpsc;

use anyhow::{Context, anyhow};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample, SampleFormat, SizedSample};

use crate::resample::{Resampler, downmix};

pub const TARGET_RATE: u32 = 16_000;

pub struct Microphone {
    pub name: String,
    pub native_rate: u32,
}

impl Microphone {
    /// Opens the default input device. Blocks of samples in [-1, 1] are sent on `tx`.
    pub fn open(tx: mpsc::Sender<Vec<f32>>) -> anyhow::Result<Self> {
        let (ready_tx, ready_rx) = mpsc::channel();

        // cpal streams are not Send on every platform, so the stream lives on
        // its own thread for the lifetime of the process.
        std::thread::Builder::new()
            .name("mic".into())
            .spawn(move || match build_stream(tx) {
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
        Ok(Self { name, native_rate })
    }
}

fn build_stream(tx: mpsc::Sender<Vec<f32>>) -> anyhow::Result<(cpal::Stream, String, u32)> {
    let device = cpal::default_host()
        .default_input_device()
        .ok_or_else(|| anyhow!("no microphone found"))?;
    let name = device
        .description()
        .map(|d| d.name().to_string())
        .unwrap_or_else(|_| "unknown".into());
    let supported = device
        .default_input_config()
        .context("reading microphone config")?;
    let rate = supported.sample_rate();
    let config = supported.config();

    let stream = match supported.sample_format() {
        SampleFormat::F32 => build::<f32>(&device, config, tx)?,
        SampleFormat::I16 => build::<i16>(&device, config, tx)?,
        SampleFormat::U16 => build::<u16>(&device, config, tx)?,
        SampleFormat::I32 => build::<i32>(&device, config, tx)?,
        other => return Err(anyhow!("unsupported microphone sample format {other:?}")),
    };
    stream.play().context("starting microphone")?;
    Ok((stream, name, rate))
}

fn build<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    tx: mpsc::Sender<Vec<f32>>,
) -> anyhow::Result<cpal::Stream>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = config.channels as usize;
    let mut resampler = Resampler::new(config.sample_rate, TARGET_RATE);
    let mut floats = Vec::new();
    let mut mono = Vec::new();

    let stream = device.build_input_stream::<T, _, _>(
        config,
        move |data: &[T], _| {
            floats.clear();
            floats.extend(data.iter().map(|&s| f32::from_sample(s)));
            mono.clear();
            downmix(&floats, channels, &mut mono);
            let mut resampled = Vec::with_capacity(mono.len() / 2);
            resampler.process(&mono, &mut resampled);
            let _ = tx.send(resampled);
        },
        |err| {
            // WASAPI reports an overrun when capture starts; it is harmless.
            if err.kind() != cpal::ErrorKind::Xrun {
                eprintln!("microphone error: {err}\r");
            }
        },
        None,
    )?;
    Ok(stream)
}
