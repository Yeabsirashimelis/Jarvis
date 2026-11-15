//! Message shapes shared with the brain. Keep in sync with docs/protocol.md.

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CoreMessage {
    Hello {
        version: u32,
    },
    UtteranceStart {
        turn: u64,
    },
    UtteranceEnd {
        turn: u64,
    },
    /// The capture ended without speech; the brain gets no audio for this turn.
    UtteranceCancel {
        turn: u64,
    },
    Interrupt,
    /// Current loudness of the user's microphone and of Jarvis's voice (0 to 1).
    Level {
        mic: f32,
        voice: f32,
    },
}

#[derive(Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BrainMessage {
    Transcript {
        turn: u64,
        text: String,
    },
    NoSpeech {
        turn: u64,
    },
    Speak {
        turn: u64,
        text: String,
    },
    ReplyEnd {
        turn: u64,
        /// Jarvis asked something: hear the answer without the wake word.
        #[serde(default)]
        listen: bool,
    },
    Stop,
    /// Start listening now, as if the wake word was heard (the Command Center's mic button).
    Listen,
    Error {
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_core_messages() {
        let json = serde_json::to_string(&CoreMessage::UtteranceStart { turn: 3 }).unwrap();
        assert_eq!(json, r#"{"type":"utterance_start","turn":3}"#);
        let json = serde_json::to_string(&CoreMessage::Interrupt).unwrap();
        assert_eq!(json, r#"{"type":"interrupt"}"#);
    }

    #[test]
    fn parses_brain_messages() {
        let msg: BrainMessage =
            serde_json::from_str(r#"{"type":"speak","turn":3,"text":"Hello, sir."}"#).unwrap();
        assert_eq!(
            msg,
            BrainMessage::Speak {
                turn: 3,
                text: "Hello, sir.".into()
            }
        );
        let msg: BrainMessage = serde_json::from_str(r#"{"type":"stop"}"#).unwrap();
        assert_eq!(msg, BrainMessage::Stop);
    }

    #[test]
    fn parses_listen() {
        let msg: BrainMessage = serde_json::from_str(r#"{"type":"listen"}"#).unwrap();
        assert_eq!(msg, BrainMessage::Listen);
    }

    #[test]
    fn reply_end_listens_only_when_asked() {
        let msg: BrainMessage =
            serde_json::from_str(r#"{"type":"reply_end","turn":2,"listen":true}"#).unwrap();
        assert_eq!(
            msg,
            BrainMessage::ReplyEnd {
                turn: 2,
                listen: true
            }
        );
        // Without the flag (or from an older brain) the wake word is needed.
        let msg: BrainMessage = serde_json::from_str(r#"{"type":"reply_end","turn":2}"#).unwrap();
        assert_eq!(
            msg,
            BrainMessage::ReplyEnd {
                turn: 2,
                listen: false
            }
        );
    }
}
