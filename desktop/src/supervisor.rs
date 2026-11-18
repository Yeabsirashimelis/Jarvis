//! Starts the brain and the voice core in the background, watches them, and
//! restarts either one if it stops. A brain or core already running (started
//! by hand in a terminal) is left alone and used as it is.

use crate::job::Job;
use std::fs::{self, File, OpenOptions};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Windows: start without a console window.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// Logs above this size are moved aside at the next start.
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
/// A process that has run this long counts as healthy again.
const HEALTHY_AFTER: Duration = Duration::from_secs(60);
/// This many stops within `CRASH_WINDOW` is a crash loop worth telling the user about.
const CRASH_LIMIT: usize = 5;
const CRASH_WINDOW: Duration = Duration::from_secs(120);
/// How long the brain must report no voice core before one is started.
const CORE_GRACE: Duration = Duration::from_secs(3);

#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    Starting,
    StartingVoice,
    Online,
    VoicePaused,
    Restarting(&'static str),
    Crashing(&'static str),
}

impl Status {
    pub fn text(&self) -> String {
        match self {
            Status::Starting => "Starting".into(),
            Status::StartingVoice => "Starting voice".into(),
            Status::Online => "Online".into(),
            Status::VoicePaused => "Voice paused".into(),
            Status::Restarting(what) => format!("Restarting the {what}"),
            Status::Crashing(what) => format!("The {what} keeps stopping — see the logs"),
        }
    }

    /// The brain answers: the Command Center can be shown.
    pub fn brain_ready(&self) -> bool {
        !matches!(self, Status::Starting | Status::Restarting("brain") | Status::Crashing("brain"))
    }
}

pub struct Settings {
    pub root: PathBuf,
    pub port: u16,
    /// Shared with the link: what the brain reports about the voice core.
    pub core_connected: Arc<AtomicBool>,
    pub link_up: Arc<AtomicBool>,
}

struct Managed {
    name: &'static str,
    child: Option<Child>,
    started: Option<Instant>,
    stops: Vec<Instant>,
    backoff: Duration,
    next_start: Instant,
}

impl Managed {
    fn new(name: &'static str) -> Self {
        Managed { name, child: None, started: None, stops: Vec::new(), backoff: Duration::from_secs(1), next_start: Instant::now() }
    }

    /// Notices a process that ended by itself; returns true if it did.
    fn reap(&mut self) -> bool {
        let Some(child) = self.child.as_mut() else { return false };
        match child.try_wait() {
            Ok(Some(status)) => {
                eprintln!("[supervisor] {} stopped ({status})", self.name);
                self.child = None;
                let now = Instant::now();
                if self.started.is_some_and(|s| now - s >= HEALTHY_AFTER) {
                    self.backoff = Duration::from_secs(1);
                }
                self.stops.push(now);
                self.stops.retain(|t| now - *t < CRASH_WINDOW);
                self.next_start = now + self.backoff;
                self.backoff = (self.backoff * 2).min(Duration::from_secs(if self.crashing() { 60 } else { 30 }));
                true
            }
            _ => false,
        }
    }

    fn crashing(&self) -> bool {
        self.stops.len() >= CRASH_LIMIT
    }

    fn kill(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn reset(&mut self) {
        self.stops.clear();
        self.backoff = Duration::from_secs(1);
        self.next_start = Instant::now();
    }
}

struct Inner {
    brain: Managed,
    core: Managed,
    voice_paused: bool,
    stopping: bool,
    status: Status,
    core_absent_since: Option<Instant>,
}

#[derive(Clone)]
pub struct Supervisor {
    inner: Arc<Mutex<Inner>>,
}

impl Supervisor {
    pub fn start(settings: Settings, on_status: impl Fn(&Status) + Send + 'static) -> Supervisor {
        let inner = Arc::new(Mutex::new(Inner {
            brain: Managed::new("brain"),
            core: Managed::new("voice core"),
            voice_paused: false,
            stopping: false,
            status: Status::Starting,
            core_absent_since: None,
        }));
        let job = Job::new();
        let logs = settings.root.join("data").join("logs");
        let _ = fs::create_dir_all(&logs);
        let supervisor = Supervisor { inner: inner.clone() };
        std::thread::Builder::new()
            .name("supervisor".into())
            .spawn(move || {
                on_status(&Status::Starting);
                loop {
                    std::thread::sleep(Duration::from_millis(500));
                    let mut s = inner.lock().unwrap();
                    if s.stopping {
                        break;
                    }
                    let status = tick(&mut s, &settings, job.as_ref(), &logs);
                    if status != s.status {
                        s.status = status.clone();
                        drop(s);
                        on_status(&status);
                    }
                }
            })
            .expect("starting the supervisor");
        supervisor
    }

    pub fn voice_paused(&self) -> bool {
        self.inner.lock().unwrap().voice_paused
    }

    /// Pausing stops the voice core (no listening, no speaking) until resumed.
    pub fn set_voice_paused(&self, paused: bool) {
        let mut s = self.inner.lock().unwrap();
        s.voice_paused = paused;
        if paused {
            s.core.kill();
        } else {
            s.core.reset();
        }
    }

    /// Stops both and starts them again straight away.
    pub fn restart(&self) {
        let mut s = self.inner.lock().unwrap();
        s.core.kill();
        s.brain.kill();
        s.brain.reset();
        s.core.reset();
    }

    /// Stops both for good (the app is quitting).
    pub fn stop(&self) {
        let mut s = self.inner.lock().unwrap();
        s.stopping = true;
        s.core.kill();
        s.brain.kill();
    }
}

fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).is_ok()
}

/// One look at both processes; returns the status to show.
fn tick(s: &mut Inner, settings: &Settings, job: Option<&Job>, logs: &Path) -> Status {
    let now = Instant::now();
    let brain_stopped = s.brain.reap();
    let core_stopped = s.core.reap();

    // The brain: ours, or one already listening on the port (started by hand).
    let brain_up = port_open(settings.port);
    if s.brain.child.is_none() && !brain_up && now >= s.brain.next_start {
        s.brain.child = spawn_brain(settings, logs, job);
        s.brain.started = Some(now);
        if s.brain.child.is_none() {
            s.brain.next_start = now + Duration::from_secs(10);
        }
    }
    if !brain_up {
        s.core_absent_since = None;
        return if s.brain.crashing() {
            Status::Crashing("brain")
        } else if brain_stopped || !s.brain.stops.is_empty() {
            Status::Restarting("brain")
        } else {
            Status::Starting
        };
    }

    // The voice core: only once the brain is up, and only if the brain has none.
    if s.voice_paused {
        return Status::VoicePaused;
    }
    let connected = settings.link_up.load(Ordering::SeqCst) && settings.core_connected.load(Ordering::SeqCst);
    if connected {
        s.core_absent_since = None;
        return Status::Online;
    }
    if !settings.link_up.load(Ordering::SeqCst) {
        return Status::StartingVoice;
    }
    let absent_since = *s.core_absent_since.get_or_insert(now);
    if s.core.child.is_none() && now - absent_since >= CORE_GRACE && now >= s.core.next_start {
        s.core.child = spawn_core(settings, logs, job);
        s.core.started = Some(now);
        if s.core.child.is_none() {
            s.core.next_start = now + Duration::from_secs(10);
        }
    }
    if s.core.crashing() {
        Status::Crashing("voice core")
    } else if core_stopped || (!s.core.stops.is_empty() && s.core.child.is_some()) {
        Status::Restarting("voice core")
    } else {
        Status::StartingVoice
    }
}

/// Appends to `name.log`, moving an oversized one to `name.old.log` first.
fn log_file(logs: &Path, name: &str) -> Option<File> {
    let path = logs.join(format!("{name}.log"));
    if fs::metadata(&path).is_ok_and(|m| m.len() > MAX_LOG_BYTES) {
        let _ = fs::rename(&path, logs.join(format!("{name}.old.log")));
    }
    OpenOptions::new().create(true).append(true).open(path).ok()
}

fn launch(mut command: Command, logs: &Path, name: &str, job: Option<&Job>) -> Option<Child> {
    let log = log_file(logs, name)?;
    command.stdin(Stdio::null()).stdout(log.try_clone().ok()?).stderr(log);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    match command.spawn() {
        Ok(child) => {
            if let Some(job) = job {
                job.assign(&child);
            }
            eprintln!("[supervisor] started {name} (pid {})", child.id());
            Some(child)
        }
        Err(err) => {
            eprintln!("[supervisor] couldn't start {name}: {err}");
            None
        }
    }
}

fn spawn_brain(settings: &Settings, logs: &Path, job: Option<&Job>) -> Option<Child> {
    let mut command = Command::new("node");
    command
        .arg("--env-file-if-exists=.env")
        .arg("src/index.ts")
        .current_dir(settings.root.join("brain"))
        .env("JARVIS_PORT", settings.port.to_string());
    launch(command, logs, "brain", job)
}

fn spawn_core(settings: &Settings, logs: &Path, job: Option<&Job>) -> Option<Child> {
    let core = settings.root.join("core");
    let mut command = Command::new(core.join("target").join("release").join("jarvis-core.exe"));
    command.current_dir(&core).env("JARVIS_BRAIN_URL", format!("ws://127.0.0.1:{}", settings.port));
    launch(command, logs, "core", job)
}
