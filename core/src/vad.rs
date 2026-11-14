//! Silero voice activity detection. Feed 512-sample frames of 16 kHz audio;
//! each call returns the probability that the frame contains speech.

use std::path::Path;

use anyhow::Context;
use ndarray::{Array2, Array3};
use ort::environment::Environment;
use ort::session::Session;
use ort::value::Tensor;

pub const FRAME: usize = 512;
const CONTEXT: usize = 64;

pub struct Vad {
    session: Session,
    state: Array3<f32>,
    context: [f32; CONTEXT],
}

impl Vad {
    pub fn load(env: &Environment, model: &Path) -> anyhow::Result<Self> {
        let session = Session::builder(env)?
            .with_intra_threads(1)
            .map_err(ort::Error::<()>::from)?
            .commit_from_file(model)
            .with_context(|| format!("loading {}", model.display()))?;
        Ok(Self {
            session,
            state: Array3::zeros((2, 1, 128)),
            context: [0.0; CONTEXT],
        })
    }

    pub fn reset(&mut self) {
        self.state.fill(0.0);
        self.context = [0.0; CONTEXT];
    }

    /// `frame` holds 512 samples in [-1, 1].
    pub fn process(&mut self, frame: &[f32]) -> anyhow::Result<f32> {
        assert_eq!(frame.len(), FRAME);

        // The model expects the last 64 samples of the previous input in front.
        let mut input = Vec::with_capacity(CONTEXT + FRAME);
        input.extend_from_slice(&self.context);
        input.extend_from_slice(frame);
        self.context.copy_from_slice(&frame[FRAME - CONTEXT..]);

        let outputs = self.session.run(ort::inputs![
            "input" => Tensor::from_array(Array2::from_shape_vec((1, CONTEXT + FRAME), input)?)?,
            "state" => Tensor::from_array(self.state.clone())?,
            "sr" => Tensor::from_array(((), vec![16_000i64]))?,
        ])?;

        let probability = outputs["output"]
            .try_extract_array::<f32>()?
            .iter()
            .copied()
            .next()
            .unwrap_or(0.0);
        self.state = outputs["stateN"]
            .try_extract_array::<f32>()?
            .to_owned()
            .into_dimensionality()?;
        Ok(probability)
    }
}
