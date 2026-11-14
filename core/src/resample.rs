//! Streaming linear resampler. Good enough for speech going to Whisper and
//! avoids pulling in a DSP crate.

pub struct Resampler {
    from: u64,
    to: u64,
    /// Read position in units of 1/`to` input samples, relative to a virtual
    /// sample -1 (the last sample of the previous block). Integer so that
    /// block size never changes the output.
    pos: u64,
    last: f32,
}

impl Resampler {
    pub fn new(from_rate: u32, to_rate: u32) -> Self {
        Self { from: from_rate as u64, to: to_rate as u64, pos: 0, last: 0.0 }
    }

    /// Forgets the previous block, e.g. at the start of a new utterance.
    pub fn reset(&mut self) {
        self.pos = 0;
        self.last = 0.0;
    }

    /// Resamples one block of mono input, carrying state across calls.
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        if input.is_empty() {
            return;
        }
        let len = input.len() as u64;
        while self.pos < len * self.to {
            let whole = self.pos / self.to;
            let frac = (self.pos % self.to) as f32 / self.to as f32;
            let a = if whole == 0 { self.last } else { input[whole as usize - 1] };
            let b = input[whole as usize];
            out.push(a + (b - a) * frac);
            self.pos += self.from;
        }
        self.pos -= len * self.to;
        self.last = input[input.len() - 1];
    }
}

/// Averages interleaved channels down to mono.
pub fn downmix(input: &[f32], channels: usize, out: &mut Vec<f32>) {
    if channels <= 1 {
        out.extend_from_slice(input);
        return;
    }
    out.extend(input.chunks_exact(channels).map(|frame| frame.iter().sum::<f32>() / channels as f32));
}

/// Converts float samples to little-endian 16-bit PCM bytes.
pub fn to_pcm16(input: &[f32], out: &mut Vec<u8>) {
    for &s in input {
        let v = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
        out.extend_from_slice(&v.to_le_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downsamples_48k_to_16k_by_three() {
        let mut r = Resampler::new(48_000, 16_000);
        let input: Vec<f32> = (0..4800).map(|i| i as f32).collect();
        let mut out = Vec::new();
        r.process(&input, &mut out);
        assert_eq!(out.len(), 1600);
    }

    #[test]
    fn output_length_is_stable_across_block_sizes() {
        let input: Vec<f32> = (0..44_100).map(|i| (i as f32 * 0.01).sin()).collect();

        let mut whole = Vec::new();
        Resampler::new(44_100, 16_000).process(&input, &mut whole);

        let mut chunked = Vec::new();
        let mut r = Resampler::new(44_100, 16_000);
        for block in input.chunks(441) {
            r.process(block, &mut chunked);
        }

        assert_eq!(whole.len(), chunked.len());
        assert!((whole.len() as i64 - 16_000).abs() <= 1);
        for (a, b) in whole.iter().zip(&chunked) {
            assert!((a - b).abs() < 1e-4);
        }
    }

    #[test]
    fn downmixes_stereo() {
        let mut out = Vec::new();
        downmix(&[1.0, 0.0, 0.5, 0.5], 2, &mut out);
        assert_eq!(out, vec![0.5, 0.5]);
    }

    #[test]
    fn clamps_when_converting_to_pcm16() {
        let mut out = Vec::new();
        to_pcm16(&[2.0, -2.0, 0.0], &mut out);
        assert_eq!(out, [0xff, 0x7f, 0x01, 0x80, 0x00, 0x00]);
    }
}
