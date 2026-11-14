//! Terminal key handling for push-to-talk.

use crossterm::event::{self, Event, KeyCode, KeyEventKind, KeyModifiers};
use crossterm::terminal;
use tokio::sync::mpsc;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Key {
    Talk,
    NextVoice,
    Quit,
}

/// Puts the terminal in raw mode for the lifetime of the guard.
pub struct RawMode;

impl RawMode {
    pub fn enable() -> anyhow::Result<Self> {
        terminal::enable_raw_mode()?;
        Ok(Self)
    }
}

impl Drop for RawMode {
    fn drop(&mut self) {
        let _ = terminal::disable_raw_mode();
    }
}

pub fn spawn() -> mpsc::UnboundedReceiver<Key> {
    let (tx, rx) = mpsc::unbounded_channel();
    std::thread::Builder::new()
        .name("keyboard".into())
        .spawn(move || {
            while let Ok(ev) = event::read() {
                let Event::Key(key) = ev else { continue };
                // Windows reports presses, repeats and releases; act on presses only.
                if key.kind != KeyEventKind::Press {
                    continue;
                }
                let mapped = match key.code {
                    KeyCode::Char(' ') => Key::Talk,
                    KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                        Key::Quit
                    }
                    KeyCode::Char('v') => Key::NextVoice,
                    KeyCode::Char('q') | KeyCode::Esc => Key::Quit,
                    _ => continue,
                };
                if tx.send(mapped).is_err() {
                    break;
                }
            }
        })
        .expect("spawning keyboard thread");
    rx
}
