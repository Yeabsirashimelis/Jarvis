//! Jarvis as a Windows app: the Command Center in its own window, a tray icon,
//! Ctrl+Space to talk from anywhere, and a supervisor that keeps the brain and
//! the voice core running in the background.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod job;
mod link;
mod supervisor;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use supervisor::{Settings, Status, Supervisor};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_window_state::StateFlags;

/// Passed by Windows at sign-in, so Jarvis starts quietly in the tray.
const HIDDEN_ARG: &str = "--hidden";

/// The Jarvis folder (brain, core, data). Set at build time; `JARVIS_HOME` overrides it.
fn project_root() -> PathBuf {
    std::env::var_os("JARVIS_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".."))
}

fn port() -> u16 {
    std::env::var("JARVIS_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(7777)
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main")
}

fn show_window(app: &AppHandle) {
    if let Some(window) = main_window(app) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// True when the user can see the window, so a notification would be noise.
fn window_in_view(app: &AppHandle) -> bool {
    main_window(app).is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

/// The first time the installed app runs, it starts with Windows from then on.
fn first_run_autostart(app: &AppHandle, root: &PathBuf) {
    if cfg!(debug_assertions) {
        return;
    }
    let marker = root.join("data").join("desktop.json");
    if marker.exists() {
        return;
    }
    let _ = app.autolaunch().enable();
    let _ = std::fs::write(marker, r#"{"autostartConfigured":true}"#);
}

fn main() {
    let root = project_root();
    let port = port();
    let started_hidden = std::env::args().any(|a| a == HIDDEN_ARG);
    let core_connected = Arc::new(AtomicBool::new(false));
    let link_up = Arc::new(AtomicBool::new(false));
    let supervisor: Arc<Mutex<Option<Supervisor>>> = Arc::new(Mutex::new(None));
    let talk = Shortcut::new(Some(Modifiers::CONTROL), Code::Space);

    let app = tauri::Builder::default()
        // A second launch (Start menu while already running) just shows the window.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_window(app)))
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![HIDDEN_ARG])))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_window_state::Builder::default().with_state_flags(StateFlags::all() & !StateFlags::VISIBLE).build())
        .plugin({
            let supervisor = supervisor.clone();
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if shortcut != &talk || event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let paused = supervisor.lock().unwrap().as_ref().is_some_and(|s| s.voice_paused());
                    if paused {
                        notify(app, "Jarvis", "Voice is paused. Resume it from the tray icon.");
                        return;
                    }
                    let app = app.clone();
                    std::thread::spawn(move || {
                        if let Err(err) = link::listen(port) {
                            eprintln!("[shortcut] couldn't reach Jarvis: {err}");
                            notify(&app, "Jarvis", "Jarvis isn't running yet.");
                        }
                    });
                })
                .build()
        })
        .setup({
            let supervisor = supervisor.clone();
            let root = root.clone();
            move |app| {
                let handle = app.handle().clone();

                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Jarvis")
                    .inner_size(1440.0, 900.0)
                    .min_inner_size(900.0, 600.0)
                    .visible(!started_hidden)
                    // Keep the browser cache with Jarvis's data on D:, not on the system drive.
                    .data_directory(root.join("data").join("webview"))
                    .build()?;

                // Tray: status line, then the controls.
                let status_item = MenuItem::with_id(app, "status", "Starting", false, None::<&str>)?;
                let open = MenuItem::with_id(app, "open", "Open Jarvis", true, None::<&str>)?;
                let pause = MenuItem::with_id(app, "pause", "Pause voice", true, None::<&str>)?;
                let restart = MenuItem::with_id(app, "restart", "Restart Jarvis", true, None::<&str>)?;
                let logs = MenuItem::with_id(app, "logs", "Open logs", true, None::<&str>)?;
                let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
                let autostart = CheckMenuItem::with_id(app, "autostart", "Start with Windows", true, autostart_on, None::<&str>)?;
                let quit = MenuItem::with_id(app, "quit", "Quit Jarvis", true, None::<&str>)?;
                let menu: Menu<Wry> = Menu::with_items(
                    app,
                    &[&status_item, &PredefinedMenuItem::separator(app)?, &open, &pause, &restart, &logs, &autostart, &PredefinedMenuItem::separator(app)?, &quit],
                )?;

                let menu_supervisor = supervisor.clone();
                let menu_root = root.clone();
                let pause_item = pause.clone();
                let autostart_item = autostart.clone();
                TrayIconBuilder::with_id("main")
                    .icon(app.default_window_icon().cloned().expect("app icon"))
                    .tooltip("Jarvis — starting")
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(move |app, event| {
                        let current = menu_supervisor.lock().unwrap().clone();
                        match event.id.as_ref() {
                            "open" => show_window(app),
                            "pause" => {
                                if let Some(s) = current {
                                    let paused = !s.voice_paused();
                                    s.set_voice_paused(paused);
                                    let _ = pause_item.set_text(if paused { "Resume voice" } else { "Pause voice" });
                                }
                            }
                            "restart" => {
                                if let Some(s) = current {
                                    s.restart();
                                }
                            }
                            "logs" => {
                                let _ = std::process::Command::new("explorer").arg(menu_root.join("data").join("logs")).spawn();
                            }
                            "autostart" => {
                                let launcher = app.autolaunch();
                                let on = launcher.is_enabled().unwrap_or(false);
                                let _ = if on { launcher.disable() } else { launcher.enable() };
                                let _ = autostart_item.set_checked(launcher.is_enabled().unwrap_or(!on));
                            }
                            "quit" => {
                                if let Some(s) = current {
                                    s.stop();
                                }
                                app.exit(0);
                            }
                            _ => {}
                        }
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                            show_window(tray.app_handle());
                        }
                    })
                    .build(app)?;

                first_run_autostart(&handle, &root);
                if let Err(err) = handle.global_shortcut().register(talk) {
                    eprintln!("[shortcut] Ctrl+Space is taken: {err}");
                    notify(&handle, "Jarvis", "Ctrl+Space is used by another program, so the talk shortcut is off.");
                }

                // Notifications when the window isn't in view.
                let link_app = handle.clone();
                link::start(port, core_connected.clone(), link_up.clone(), move |event| {
                    if window_in_view(&link_app) {
                        return;
                    }
                    match event {
                        link::Event::Approval(title) => notify(&link_app, "Jarvis needs your OK", &title),
                        link::Event::Artifact(text) => notify(&link_app, "Jarvis", &text),
                    }
                });

                // The supervisor reports progress to the tray and the starting screen,
                // and the window switches to the Command Center once the brain answers.
                let status_app = handle.clone();
                let navigated = Arc::new(AtomicBool::new(false));
                let started = Supervisor::start(
                    Settings { root: root.clone(), port, core_connected: core_connected.clone(), link_up: link_up.clone() },
                    move |status: &Status| {
                        let text = status.text();
                        let _ = status_item.set_text(&text);
                        if let Some(tray) = status_app.tray_by_id("main") {
                            let _ = tray.set_tooltip(Some(format!("Jarvis — {}", text.to_lowercase())));
                        }
                        if let Some(window) = main_window(&status_app) {
                            if status.brain_ready() {
                                if !navigated.swap(true, Ordering::SeqCst) {
                                    if let Ok(url) = format!("http://localhost:{port}/").parse() {
                                        let _ = window.navigate(url);
                                    }
                                }
                            } else if !navigated.load(Ordering::SeqCst) {
                                let _ = window.eval(&format!("window.setStatus && window.setStatus({:?})", text));
                            }
                        }
                        if let Status::Crashing(_) = status {
                            notify(&status_app, "Jarvis", &text);
                        }
                    },
                );
                *supervisor.lock().unwrap() = Some(started);
                Ok(())
            }
        })
        // Closing the window keeps Jarvis running in the tray.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("building the Jarvis app");

    app.run(move |_app, event| {
        if let RunEvent::Exit = event {
            if let Some(s) = supervisor.lock().unwrap().as_ref() {
                s.stop();
            }
        }
    });
}
