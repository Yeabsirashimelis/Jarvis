//! Decides when the user has finished speaking, from per-frame VAD scores.

/// Duration of one VAD frame (512 samples at 16 kHz).
pub const FRAME_MS: u32 = 32;

#[derive(Debug, Clone, Copy)]
pub struct EndpointConfig {
    /// A frame at or above this probability counts as speech.
    pub speech_threshold: f32,
    /// A frame below this counts as silence. Frames in between change nothing,
    /// which stops trailing breaths from extending the utterance.
    pub silence_threshold: f32,
    /// Speech needed before the utterance counts as real.
    pub min_speech_ms: u32,
    /// Silence after speech that ends the utterance.
    pub end_silence_ms: u32,
    /// Give up if no speech starts within this time.
    pub no_speech_timeout_ms: u32,
    /// Hard cap on utterance length.
    pub max_ms: u32,
}

impl Default for EndpointConfig {
    fn default() -> Self {
        Self {
            speech_threshold: 0.5,
            silence_threshold: 0.35,
            min_speech_ms: 160,
            end_silence_ms: 700,
            no_speech_timeout_ms: 5_000,
            max_ms: 20_000,
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Decision {
    Continue,
    End { had_speech: bool },
}

pub struct Endpointer {
    config: EndpointConfig,
    elapsed_ms: u32,
    speech_ms: u32,
    silence_ms: u32,
    heard_speech: bool,
}

impl Endpointer {
    pub fn new(config: EndpointConfig) -> Self {
        Self {
            config,
            elapsed_ms: 0,
            speech_ms: 0,
            silence_ms: 0,
            heard_speech: false,
        }
    }

    pub fn push(&mut self, probability: f32) -> Decision {
        let c = &self.config;
        self.elapsed_ms += FRAME_MS;

        if probability >= c.speech_threshold {
            self.speech_ms += FRAME_MS;
            self.silence_ms = 0;
            if self.speech_ms >= c.min_speech_ms {
                self.heard_speech = true;
            }
        } else if probability < c.silence_threshold {
            self.silence_ms += FRAME_MS;
        }

        if self.heard_speech && self.silence_ms >= c.end_silence_ms {
            return Decision::End { had_speech: true };
        }
        if !self.heard_speech && self.elapsed_ms >= c.no_speech_timeout_ms {
            return Decision::End { had_speech: false };
        }
        if self.elapsed_ms >= c.max_ms {
            return Decision::End {
                had_speech: self.heard_speech,
            };
        }
        Decision::Continue
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(endpointer: &mut Endpointer, probability: f32, ms: u32) -> Option<Decision> {
        for _ in 0..ms / FRAME_MS {
            let d = endpointer.push(probability);
            if d != Decision::Continue {
                return Some(d);
            }
        }
        None
    }

    #[test]
    fn ends_after_silence_following_speech() {
        let mut e = Endpointer::new(EndpointConfig::default());
        assert_eq!(run(&mut e, 0.0, 500), None);
        assert_eq!(run(&mut e, 0.9, 1_000), None);
        assert_eq!(
            run(&mut e, 0.0, 800),
            Some(Decision::End { had_speech: true })
        );
    }

    #[test]
    fn short_pauses_do_not_end_the_utterance() {
        let mut e = Endpointer::new(EndpointConfig::default());
        assert_eq!(run(&mut e, 0.9, 600), None);
        assert_eq!(run(&mut e, 0.0, 400), None);
        assert_eq!(run(&mut e, 0.9, 600), None);
        assert_eq!(
            run(&mut e, 0.0, 800),
            Some(Decision::End { had_speech: true })
        );
    }

    #[test]
    fn a_click_is_not_speech() {
        let mut e = Endpointer::new(EndpointConfig::default());
        assert_eq!(run(&mut e, 0.9, 64), None);
        assert_eq!(
            run(&mut e, 0.0, 6_000),
            Some(Decision::End { had_speech: false })
        );
    }

    #[test]
    fn uncertain_frames_neither_extend_nor_end() {
        let mut e = Endpointer::new(EndpointConfig::default());
        assert_eq!(run(&mut e, 0.9, 500), None);
        assert_eq!(run(&mut e, 0.4, 2_000), None);
        assert_eq!(
            run(&mut e, 0.0, 800),
            Some(Decision::End { had_speech: true })
        );
    }

    #[test]
    fn caps_long_utterances() {
        let mut e = Endpointer::new(EndpointConfig::default());
        assert_eq!(
            run(&mut e, 0.9, 25_000),
            Some(Decision::End { had_speech: true })
        );
    }
}
