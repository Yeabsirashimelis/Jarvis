//! Loudness meters shared between audio threads and the main loop.

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use rodio::Source;
use rodio::{ChannelCount, Sample, SampleRate};

/// The most recent loudness (RMS, 0.0 to 1.0) of a stream of samples.
#[derive(Clone, Default)]
pub struct Level(Arc<AtomicU32>);

impl Level {
    pub fn get(&self) -> f32 {
        f32::from_bits(self.0.load(Ordering::Relaxed))
    }

    pub fn set(&self, value: f32) {
        self.0.store(value.to_bits(), Ordering::Relaxed);
    }
}

/// Root mean square of a block of samples.
pub fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

/// Samples per measurement: about 25 ms at Piper's 22.05 kHz.
const WINDOW: usize = 512;

/// Wraps a source and updates `level` as its samples are actually played,
/// so the measurement follows what the speakers are producing right now.
pub struct LevelMeter<S> {
    inner: S,
    level: Level,
    sum: f32,
    count: usize,
}

impl<S> LevelMeter<S> {
    pub fn new(inner: S, level: Level) -> Self {
        Self {
            inner,
            level,
            sum: 0.0,
            count: 0,
        }
    }
}

impl<S: Source> Iterator for LevelMeter<S> {
    type Item = Sample;

    fn next(&mut self) -> Option<Sample> {
        let sample = self.inner.next()?;
        self.sum += sample * sample;
        self.count += 1;
        if self.count == WINDOW {
            self.level.set((self.sum / WINDOW as f32).sqrt());
            self.sum = 0.0;
            self.count = 0;
        }
        Some(sample)
    }
}

impl<S: Source> Source for LevelMeter<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }

    fn channels(&self) -> ChannelCount {
        self.inner.channels()
    }

    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;
    use std::num::NonZero;

    #[test]
    fn rms_of_a_constant_signal_is_its_amplitude() {
        assert!((rms(&[0.5, -0.5, 0.5, -0.5]) - 0.5).abs() < 1e-6);
        assert_eq!(rms(&[]), 0.0);
    }

    #[test]
    fn meter_reports_loudness_as_samples_are_played() {
        let level = Level::default();
        let buffer = SamplesBuffer::new(
            NonZero::new(1).unwrap(),
            NonZero::new(22_050).unwrap(),
            vec![0.25; WINDOW * 2],
        );
        let played: Vec<Sample> = LevelMeter::new(buffer, level.clone()).collect();
        assert_eq!(played.len(), WINDOW * 2);
        assert!((level.get() - 0.25).abs() < 1e-6);
    }
}
