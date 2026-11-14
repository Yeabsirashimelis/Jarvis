//! openWakeWord detector for "hey jarvis". Three models run in sequence on
//! 80 ms steps: raw audio -> mel spectrogram -> speech embedding -> score.

use std::collections::VecDeque;
use std::path::Path;

use anyhow::Context;
use ndarray::{Array2, Array3, Array4};
use ort::environment::Environment;
use ort::session::Session;
use ort::value::Tensor;

/// Audio consumed per prediction (80 ms at 16 kHz).
pub const STEP: usize = 1280;
/// Previous samples the mel model needs in front of each step.
const MEL_CONTEXT: usize = 480;
const MEL_BINS: usize = 32;
const MEL_WINDOW: usize = 76;
const MEL_MAX_FRAMES: usize = 970;
const EMBEDDING: usize = 96;
const EMBEDDING_WINDOW: usize = 16;
const EMBEDDING_MAX: usize = 120;
/// Scores are unreliable until the buffers hold real audio.
const WARMUP_PREDICTIONS: usize = 5;

pub struct WakeWord {
    mel: Session,
    embedding: Session,
    detector: Session,
    history: VecDeque<i16>,
    pending: Vec<i16>,
    mel_frames: VecDeque<[f32; MEL_BINS]>,
    embeddings: VecDeque<[f32; EMBEDDING]>,
    predictions: usize,
}

impl WakeWord {
    pub fn load(env: &Environment, models: &Path, keyword: &str) -> anyhow::Result<Self> {
        let open = |name: &str| -> anyhow::Result<Session> {
            let path = models.join(name);
            Session::builder(env)?
                .with_intra_threads(1)
                .map_err(ort::Error::<()>::from)?
                .commit_from_file(&path)
                .with_context(|| format!("loading {}", path.display()))
        };
        let mut detector = Self {
            mel: open("melspectrogram.onnx")?,
            embedding: open("embedding_model.onnx")?,
            detector: open(keyword)?,
            history: VecDeque::new(),
            pending: Vec::new(),
            mel_frames: VecDeque::new(),
            embeddings: VecDeque::new(),
            predictions: 0,
        };
        detector.reset();
        Ok(detector)
    }

    pub fn reset(&mut self) {
        self.history.clear();
        self.pending.clear();
        self.mel_frames = std::iter::repeat_n([1.0; MEL_BINS], MEL_WINDOW).collect();
        self.embeddings.clear();
        self.predictions = 0;
    }

    /// Feeds 16 kHz audio. Returns the highest score among the steps it
    /// completed, or `None` if it didn't complete one.
    pub fn push(&mut self, samples: &[i16]) -> anyhow::Result<Option<f32>> {
        self.pending.extend_from_slice(samples);
        let mut best: Option<f32> = None;

        while self.pending.len() >= STEP {
            let step: Vec<i16> = self.pending.drain(..STEP).collect();
            if let Some(score) = self.step(&step)? {
                best = Some(best.map_or(score, |b| b.max(score)));
            }
        }
        Ok(best)
    }

    fn step(&mut self, step: &[i16]) -> anyhow::Result<Option<f32>> {
        // Mel spectrogram over the new audio plus a little context. The model
        // expects raw int16 values as floats, without scaling.
        let input: Vec<f32> = self.history.iter().chain(step).map(|&s| s as f32).collect();
        let len = input.len();
        let outputs = self.mel.run(ort::inputs![
            "input" => Tensor::from_array(Array2::from_shape_vec((1, len), input)?)?,
        ])?;
        let (_, mel) = outputs["output"].try_extract_tensor::<f32>()?;
        for frame in mel.chunks_exact(MEL_BINS) {
            let mut row = [0.0; MEL_BINS];
            for (dst, &v) in row.iter_mut().zip(frame) {
                *dst = v / 10.0 + 2.0;
            }
            self.mel_frames.push_back(row);
        }
        drop(outputs);
        while self.mel_frames.len() > MEL_MAX_FRAMES {
            self.mel_frames.pop_front();
        }

        self.history.extend(step);
        while self.history.len() > MEL_CONTEXT {
            self.history.pop_front();
        }

        // One embedding from the latest 76 mel frames.
        let window: Vec<f32> = self
            .mel_frames
            .iter()
            .skip(self.mel_frames.len() - MEL_WINDOW)
            .flatten()
            .copied()
            .collect();
        let outputs = self.embedding.run(ort::inputs![
            "input_1" => Tensor::from_array(Array4::from_shape_vec((1, MEL_WINDOW, MEL_BINS, 1), window)?)?,
        ])?;
        let (_, features) = outputs[0].try_extract_tensor::<f32>()?;
        let mut embedding = [0.0; EMBEDDING];
        embedding.copy_from_slice(&features[..EMBEDDING]);
        drop(outputs);
        self.embeddings.push_back(embedding);
        while self.embeddings.len() > EMBEDDING_MAX {
            self.embeddings.pop_front();
        }

        if self.embeddings.len() < EMBEDDING_WINDOW {
            return Ok(None);
        }

        // Keyword score from the latest 16 embeddings (1.28 s of audio).
        let window: Vec<f32> = self
            .embeddings
            .iter()
            .skip(self.embeddings.len() - EMBEDDING_WINDOW)
            .flatten()
            .copied()
            .collect();
        let outputs =
            self.detector
                .run(ort::inputs![Tensor::from_array(Array3::from_shape_vec(
                    (1, EMBEDDING_WINDOW, EMBEDDING),
                    window
                )?)?,])?;
        let (_, score) = outputs[0].try_extract_tensor::<f32>()?;
        let score = score.first().copied().unwrap_or(0.0);

        self.predictions += 1;
        Ok(Some(if self.predictions <= WARMUP_PREDICTIONS {
            0.0
        } else {
            score
        }))
    }
}
