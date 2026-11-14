//! The Piper voices Jarvis can speak with.

pub struct Voice {
    pub name: &'static str,
    pub label: &'static str,
    pub model: &'static str,
    /// Speaker index inside a multi-speaker model.
    pub speaker: Option<u32>,
}

pub const VOICES: &[Voice] = &[
    Voice {
        name: "alan",
        label: "Alan",
        model: "en_GB-alan-medium.onnx",
        speaker: None,
    },
    Voice {
        name: "obadiah",
        label: "Obadiah",
        model: "en_GB-semaine-medium.onnx",
        speaker: Some(2),
    },
];

pub fn index_of(name: &str) -> Option<usize> {
    VOICES
        .iter()
        .position(|v| v.name.eq_ignore_ascii_case(name.trim()))
}

pub fn names() -> String {
    VOICES.iter().map(|v| v.name).collect::<Vec<_>>().join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_voices_by_name_ignoring_case() {
        assert_eq!(index_of("alan"), Some(0));
        assert_eq!(index_of(" Obadiah "), Some(1));
        assert_eq!(index_of("paul"), None);
    }
}
