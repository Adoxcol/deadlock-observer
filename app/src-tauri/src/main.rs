//! Castlock: a small window around the standalone spectator, for staff who'd rather not use a terminal.
//!
//! It runs `observer.exe start --app` (the observer, packaged with Node.js) from its own folder, shows its log, and puts
//! the launcher's questions up as buttons. The observer starts the bundled `live-events.exe` (a Windows build of
//! deadlock-api's live-events) and the download-ahead proxy itself, so nothing needs Docker. Once the spectator runs,
//! its control room opens in a second window, loaded from the spectator on 127.0.0.1; that window gets no access to the
//! app. Every process of a run is in a Windows job object, so closing the app, or a run that won't stop, ends them all.
//! Steam is started by this app, not by the observer, so it stays out of that job.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, Window, WindowEvent};
use tauri_plugin_updater::UpdaterExt;

/// The observer's lines for the app start with this, then JSON; every other line is its log.
const APP_PREFIX: &str = "@app ";
/// The only address the observer may ask the app to open: Steam starting Deadlock with launch options.
const STEAM_RUN: &str = "steam://run/1422450//";
/// How long a run gets to stop after `:quit`, then after its input closes, before it's ended.
const QUIT_GRACE: Duration = Duration::from_secs(4);
const CLOSE_GRACE: Duration = Duration::from_secs(2);
/// How many runs' logs are kept.
const KEEP_RUN_LOGS: usize = 10;

struct Run {
    id: u64,
    child: Child,
    stdin: Option<ChildStdin>,
    job: Option<job::Job>,
}

#[derive(Default)]
struct Observer {
    run: Option<Run>,
    last_id: u64,
    /// The main window was closed: leave once the run has stopped.
    quit_when_stopped: bool,
    updating: bool,
}

#[derive(Serialize)]
struct UpdateInfo { version: String, notes: String }

#[derive(Clone, Serialize)]
struct UpdateProgress { downloaded: u64, total: Option<u64> }

/// The page cannot supply an update URL or file: the built-in signed feed is the only source.
#[tauri::command]
async fn check_update(window: Window, app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    from_main(&window)?;
    let updater = app.updater_builder().timeout(Duration::from_secs(20)).build().map_err(|e| e.to_string())?;
    updater.check().await.map(|update| update.map(|u| UpdateInfo {
        version: u.version, notes: u.body.unwrap_or_default(),
    })).map_err(|e| format!("Could not check for updates: {e}"))
}

#[tauri::command]
async fn install_update(window: Window, app: AppHandle) -> Result<(), String> {
    from_main(&window)?;
    {
        let state = app.state::<AppState>();
        let mut obs = state.observer.lock().map_err(|e| e.to_string())?;
        begin_update(&mut obs)?;
    }
    let result = async {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let dir = exe.parent().ok_or("Cannot find the application folder")?;
        let updater = app.updater_builder()
            .timeout(Duration::from_secs(20))
            .installer_arg(format!("/OBSERVERPID={}", std::process::id()))
            // NSIS requires /D last, without quotes, including when the path contains spaces.
            .installer_arg(format!("/D={}", dir.display()))
            .build().map_err(|e| e.to_string())?;
        let mut update = updater.check().await.map_err(|e| e.to_string())?.ok_or("Already up to date")?;
        update.timeout = Some(Duration::from_secs(600));
        let mut downloaded = 0u64;
        let mut last_event = std::time::Instant::now();
        let bytes = update.download(|chunk, total| {
            downloaded += chunk as u64;
            if last_event.elapsed() >= Duration::from_millis(200) || total == Some(downloaded) {
                let _ = app.emit_to("main", "update-progress", UpdateProgress { downloaded, total });
                last_event = std::time::Instant::now();
            }
        }, || {}).await.map_err(|e| format!("Update download or signature verification failed: {e}"))?;
        // The updater verifies the signature before returning bytes. No active match can start while updating.
        update.install(bytes).map_err(|e| format!("Could not start the update installer: {e}"))
    }.await;
    if let Ok(mut obs) = app.state::<AppState>().observer.lock() { obs.updating = false; }
    result
}

fn begin_update(obs: &mut Observer) -> Result<(), String> {
    update_allowed(obs.run.is_some(), obs.updating)?;
    obs.updating = true;
    Ok(())
}

fn update_allowed(running: bool, updating: bool) -> Result<(), String> {
    if running { return Err("Stop the observer before installing an update.".into()); }
    if updating { return Err("An update is already in progress.".into()); }
    Ok(())
}

#[cfg(test)]
mod update_tests {
    use super::*;

    #[test]
    fn cannot_update_during_a_match_or_another_update() {
        assert!(update_allowed(true, false).is_err());
        assert!(update_allowed(true, true).is_err());
        assert!(update_allowed(false, true).is_err());
        assert!(update_allowed(false, false).is_ok());
        let mut observer = Observer::default();
        assert!(begin_update(&mut observer).is_ok());
        assert!(begin_update(&mut observer).is_err());
    }

    #[test]
    #[ignore = "requires OBSERVER_TEST_INSTALLER pointing to a signed release executable"]
    fn release_signature_accepts_original_and_rejects_tampering() {
        use base64::Engine;
        let decode = |value: &str| String::from_utf8(base64::engine::general_purpose::STANDARD.decode(value.trim()).unwrap()).unwrap();
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let key = minisign_verify::PublicKey::decode(&decode(config["plugins"]["updater"]["pubkey"].as_str().unwrap())).unwrap();
        let file = std::env::var("OBSERVER_TEST_INSTALLER").expect("Set OBSERVER_TEST_INSTALLER");
        let signature = minisign_verify::Signature::decode(&decode(&std::fs::read_to_string(format!("{file}.sig")).unwrap())).unwrap();
        let mut bytes = std::fs::read(file).unwrap();
        key.verify(&bytes, &signature, false).unwrap();
        bytes[100] ^= 1;
        assert!(key.verify(&bytes, &signature, false).is_err());
    }
}

struct Paths {
    /// The folder holding observer.exe, live-events.exe and web/control.
    bin: PathBuf,
    /// Settings, recordings and the API key (%APPDATA%\com.deadlockpugs.observer).
    data: PathBuf,
}

struct AppState {
    observer: Mutex<Observer>,
    paths: Paths,
}

#[derive(Clone, Serialize)]
struct Line {
    run: u64,
    text: String,
    err: bool,
}

#[derive(Clone, Serialize)]
struct Exit {
    run: u64,
    code: Option<i32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    version: String,
    running: Option<u64>,
    /// The installer started the app after an update (setup.nsi): it opens on what changed.
    updated: bool,
    api_key_set: bool,
    data_dir: String,
    missing: Vec<String>,
}

fn observer_exe(p: &Paths) -> PathBuf { p.bin.join("observer.exe") }
fn live_events_exe(p: &Paths) -> PathBuf { p.bin.join("live-events.exe") }
fn control_pages(p: &Paths) -> PathBuf { p.bin.join("web").join("control") }
fn key_file(p: &Paths) -> PathBuf { p.data.join("app.json") }

fn missing(p: &Paths) -> Vec<String> {
    [observer_exe(p), live_events_exe(p), control_pages(p).join("index.html")]
        .into_iter()
        .filter(|f| !f.exists())
        .map(|f| f.display().to_string())
        .collect()
}

/// The deadlock-api key the user typed, kept in the app's data folder. It's never part of the app's own files.
fn read_key(p: &Paths) -> Option<String> {
    let text = std::fs::read_to_string(key_file(p)).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    v.get("apiKey")?.as_str().map(str::to_owned).filter(|k| !k.is_empty())
}

/// Only the launcher window may use the app's commands.
fn from_main(window: &Window) -> Result<(), String> {
    if window.label() == "main" { Ok(()) } else { Err("not allowed from this window".into()) }
}

#[tauri::command]
fn app_info(window: Window, state: State<'_, AppState>) -> Result<Info, String> {
    from_main(&window)?;
    let running = state.observer.lock().map_err(|e| e.to_string())?.run.as_ref().map(|r| r.id);
    Ok(Info {
        version: env!("CARGO_PKG_VERSION").into(),
        running,
        updated: std::env::args().any(|a| a == "--updated"),
        api_key_set: read_key(&state.paths).is_some(),
        data_dir: state.paths.data.display().to_string(),
        missing: missing(&state.paths),
    })
}

/// Saves the deadlock-api key (an empty one removes it). It takes effect at the next start.
#[tauri::command]
fn set_api_key(window: Window, state: State<'_, AppState>, key: String) -> Result<bool, String> {
    from_main(&window)?;
    let key = key.trim();
    if !key.is_empty() && !(8..=128).contains(&key.len()) {
        return Err("That doesn't look like a deadlock-api key.".into());
    }
    if !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("That doesn't look like a deadlock-api key.".into());
    }
    std::fs::create_dir_all(&state.paths.data).map_err(|e| e.to_string())?;
    let file = key_file(&state.paths);
    if key.is_empty() {
        if file.exists() { std::fs::remove_file(&file).map_err(|e| e.to_string())?; }
        return Ok(false);
    }
    std::fs::write(&file, serde_json::json!({ "apiKey": key }).to_string()).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Starts the observer's launcher. Its output arrives as `observer-line` events, its end as `observer-exit`.
#[tauri::command]
fn start(window: Window, app: AppHandle, state: State<'_, AppState>) -> Result<u64, String> {
    from_main(&window)?;
    let mut obs = state.observer.lock().map_err(|e| e.to_string())?;
    if obs.updating { return Err("Wait for the update to finish before starting the observer.".into()); }
    if let Some(run) = &obs.run { return Ok(run.id); }
    let p = &state.paths;
    let gone = missing(p);
    if !gone.is_empty() { return Err(format!("Missing from the app's folder: {}", gone.join(", "))); }
    std::fs::create_dir_all(&p.data).map_err(|e| e.to_string())?;

    let mut cmd = Command::new(observer_exe(p));
    cmd.arg("start").arg("--app")
        .arg("--settings").arg(p.data.join("observer-settings.json"))
        .arg("--live-events-exe").arg(live_events_exe(p))
        .env("OBSERVER_CONTROL_PAGES", control_pages(p))
        .current_dir(&p.data)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(key) = read_key(p) { cmd.env("DEADLOCK_API_KEY", key); }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| format!("observer.exe didn't start: {e}"))?;
    let job = job::Job::holding(&child);
    obs.last_id += 1;
    let id = obs.last_id;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdin = child.stdin.take();
    obs.run = Some(Run { id, child, stdin, job });
    drop(obs);

    let log = RunLog::open(&state.paths.data.join("logs"));
    if let Some(err) = stderr {
        let app = app.clone();
        let log = log.clone();
        thread::spawn(move || read_lines(err, |text| { log.line(&text); let _ = app.emit_to("main", "observer-line", Line { run: id, text, err: true }); }));
    }
    if let Some(out) = stdout {
        thread::spawn(move || {
            read_lines(out, |text| {
                // The app's messages stay out of the log: one holds the control room's token, and one comes every second.
                if let Some(json) = text.strip_prefix(APP_PREFIX) { handle_message(json); } else { log.line(&text); }
                let _ = app.emit_to("main", "observer-line", Line { run: id, text, err: false });
            });
            finished(&app, id);
        });
    }
    Ok(id)
}

/// What a run printed, kept in the data folder's `logs` for the crash report. A log that can't be written is skipped.
#[derive(Clone)]
struct RunLog(Arc<Mutex<Option<std::fs::File>>>);

impl RunLog {
    fn open(dir: &Path) -> RunLog {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let _ = std::fs::create_dir_all(dir);
        // Same-length names, so their order is their age. Only this app's own run logs are ever removed.
        let mut old: Vec<PathBuf> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path())
            .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(is_run_log)).collect();
        old.sort();
        for gone in old.iter().take(old.len().saturating_sub(KEEP_RUN_LOGS - 1)) { let _ = std::fs::remove_file(gone); }
        let log = RunLog(Arc::new(Mutex::new(std::fs::File::create(dir.join(format!("app-{now:010}.log"))).ok())));
        log.line(&format!("Castlock {} (times are UTC)", env!("CARGO_PKG_VERSION")));
        log
    }

    fn line(&self, text: &str) {
        let s = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) % 86_400;
        if let Ok(mut file) = self.0.lock() {
            if let Some(f) = file.as_mut() { let _ = writeln!(f, "{:02}:{:02}:{:02}  {text}", s / 3600, s / 60 % 60, s % 60); }
        }
    }
}

fn is_run_log(name: &str) -> bool {
    name.strip_prefix("app-").and_then(|n| n.strip_suffix(".log")).is_some_and(|n| n.len() == 10 && n.bytes().all(|b| b.is_ascii_digit()))
}

fn read_lines(r: impl std::io::Read, mut each: impl FnMut(String)) {
    let mut reader = BufReader::new(r);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => return,
            Ok(_) => {
                while matches!(buf.last(), Some(b'\n' | b'\r')) { buf.pop(); }
                each(String::from_utf8_lossy(&buf).into_owned());
            }
        }
    }
}

/// The messages the app acts on itself. Only `open` is: the observer's console check asks Steam to start Deadlock.
fn handle_message(json: &str) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(json) else { return };
    if v.get("t").and_then(|t| t.as_str()) != Some("open") { return; }
    if let Some(url) = v.get("url").and_then(|u| u.as_str()) {
        let safe = url.starts_with(STEAM_RUN) && url.chars().all(|c| c.is_ascii_alphanumeric() || " /:-_".contains(c));
        if safe { open_external(url); }
    }
}

/// The run's output ended: wait for the process, end whatever it left in its job, and say so.
fn finished(app: &AppHandle, id: u64) {
    let state = app.state::<AppState>();
    let run = {
        let Ok(mut obs) = state.observer.lock() else { return };
        if obs.run.as_ref().map(|r| r.id) != Some(id) { return; }
        obs.run.take()
    };
    let Some(mut run) = run else { return };
    let code = run.child.wait().ok().and_then(|s| s.code());
    if let Some(job) = &run.job { job.terminate(); }
    drop(run);
    let _ = app.emit_to("main", "observer-exit", Exit { run: id, code });
    let quit = state.observer.lock().map(|o| o.quit_when_stopped).unwrap_or(true);
    if quit { app.exit(0); }
}

/// Sends one line to the observer: an answer to its question, or a command for the running spectator.
#[tauri::command]
fn send(window: Window, state: State<'_, AppState>, line: String) -> Result<(), String> {
    from_main(&window)?;
    if line.contains('\n') || line.contains('\r') || line.len() > 400 { return Err("one short line at a time".into()); }
    let mut obs = state.observer.lock().map_err(|e| e.to_string())?;
    let stdin = obs.run.as_mut().and_then(|r| r.stdin.as_mut()).ok_or("the observer isn't running")?;
    stdin.write_all(format!("{line}\n").as_bytes()).and_then(|()| stdin.flush()).map_err(|e| e.to_string())
}

/// Stops the run: `:quit` first (the spectator puts the game's settings back), then closing its input (which ends the
/// launcher's questions), then ending its job.
#[tauri::command]
fn stop(window: Window, app: AppHandle) -> Result<(), String> {
    from_main(&window)?;
    stop_run(&app);
    Ok(())
}

fn stop_run(app: &AppHandle) {
    let state = app.state::<AppState>();
    let id = {
        let Ok(mut obs) = state.observer.lock() else { return };
        let Some(run) = obs.run.as_mut() else { return };
        if let Some(stdin) = run.stdin.as_mut() { let _ = stdin.write_all(b":quit\n").and_then(|()| stdin.flush()); }
        run.id
    };
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<AppState>();
        let alive = || state.observer.lock().map(|o| o.run.as_ref().map(|r| r.id) == Some(id)).unwrap_or(false);
        thread::sleep(QUIT_GRACE);
        if !alive() { return; }
        if let Ok(mut obs) = state.observer.lock() {
            if let Some(run) = obs.run.as_mut().filter(|r| r.id == id) { run.stdin = None; }
        }
        thread::sleep(CLOSE_GRACE);
        if let Ok(mut obs) = state.observer.lock() {
            if let Some(run) = obs.run.as_mut().filter(|r| r.id == id) {
                match &run.job { Some(job) => job.terminate(), None => { let _ = run.child.kill(); } }
            }
        };
    });
}

/// Opens the control room (or brings it forward). Only the spectator's own address on this PC is taken. Async: on
/// Windows, making a window from a synchronous command hangs WebView2 (the new page stays blank, and the app's later
/// commands wait behind it).
#[tauri::command]
async fn open_room(window: Window, app: AppHandle, url: String) -> Result<(), String> {
    from_main(&window)?;
    let parsed: tauri::Url = url.parse().map_err(|_| "not an address")?;
    if parsed.scheme() != "http" || parsed.host_str() != Some("127.0.0.1") || parsed.port().is_none() {
        return Err("the control room is on http://127.0.0.1 only".into());
    }
    if let Some(room) = app.get_webview_window("room") {
        if room.url().map(|u| u != parsed).unwrap_or(true) { room.navigate(parsed).map_err(|e| e.to_string())?; }
        let _ = room.unminimize();
        return room.set_focus().map_err(|e| e.to_string());
    }
    let mut room = WebviewWindowBuilder::new(&app, "room", WebviewUrl::External(parsed))
        .title("Control room · Castlock")
        .inner_size(1440.0, 880.0)
        .min_inner_size(640.0, 480.0)
        // Files dropped on the window go to the page (Hero pictures); the app would take them otherwise.
        .disable_drag_drop_handler()
        .background_color(tauri::window::Color(12, 10, 8, 255));
    // The main window's WebView2 options (tauri.conf.json), which windows sharing a data folder must share: software
    // drawing (--disable-gpu: about 240 MB less, and nothing taken from the GPU Deadlock runs on) and reduced motion
    // (the control room's own reduced-motion style: drawn that way, it costs about 2% of a core instead of 60-80%).
    let main_args = app.config().app.windows.iter().find(|w| w.label == "main").and_then(|w| w.additional_browser_args.clone());
    if let Some(args) = main_args { room = room.additional_browser_args(&args); }
    room.build().map(|_| ()).map_err(|e| e.to_string())
}

/// Opens the data folder (settings, recordings, live-events.log) in Explorer.
#[tauri::command]
fn open_data_folder(window: Window, state: State<'_, AppState>) -> Result<(), String> {
    from_main(&window)?;
    std::fs::create_dir_all(&state.paths.data).map_err(|e| e.to_string())?;
    Command::new("explorer").arg(&state.paths.data).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[derive(Serialize)]
struct Report { path: String, files: u64 }

/// Saves the crash report (`observer.exe report`, report.ts) in the Downloads folder and shows it in Explorer. It works
/// while a match runs: it's a process of its own and only reads.
#[tauri::command]
async fn save_report(window: Window, app: AppHandle) -> Result<Report, String> {
    from_main(&window)?;
    let out = app.path().download_dir().map_err(|e| e.to_string())?;
    let mut cmd = {
        let p = &app.state::<AppState>().paths;
        let mut cmd = Command::new(observer_exe(p));
        cmd.arg("report").arg("--app").arg("--app-version").arg(env!("CARGO_PKG_VERSION"))
            .arg("--settings").arg(p.data.join("observer-settings.json")).arg("--out").arg(&out)
            .stdin(Stdio::null());
        // Only so the report can take the key out of the logs.
        if let Some(key) = read_key(p) { cmd.env("DEADLOCK_API_KEY", key); }
        cmd
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let done = tauri::async_runtime::spawn_blocking(move || cmd.output()).await.map_err(|e| e.to_string())?
        .map_err(|e| format!("observer.exe didn't start: {e}"))?;
    let report = report_line(&String::from_utf8_lossy(&done.stdout))
        .ok_or_else(|| format!("The report wasn't saved. {}", String::from_utf8_lossy(&done.stderr).trim()))?;
    show_in_folder(Path::new(&report.path));
    Ok(report)
}

fn report_line(out: &str) -> Option<Report> {
    out.lines().filter_map(|l| serde_json::from_str::<serde_json::Value>(l.strip_prefix(APP_PREFIX)?).ok())
        .find(|v| v["t"] == "report")
        .and_then(|v| Some(Report { path: v["path"].as_str()?.into(), files: v["files"].as_u64()? }))
}

fn show_in_folder(file: &Path) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Explorer reads its own quoting: the path is quoted, the switch isn't.
        let _ = Command::new("explorer").raw_arg(format!("/select,\"{}\"", file.display())).spawn();
    }
    #[cfg(not(windows))]
    if let Some(dir) = file.parent() { open_external(&dir.display().to_string()); }
}

#[cfg(test)]
mod report_tests {
    use super::*;

    #[test]
    fn reads_the_report_message_among_other_output() {
        let r = report_line("a warning\n@app {\"t\":\"report\",\"path\":\"C:\\\\x.zip\",\"files\":4}\n").unwrap();
        assert_eq!((r.path.as_str(), r.files), ("C:\\x.zip", 4));
        assert!(report_line("Error: no space left").is_none());
    }

    #[test]
    fn keeps_the_newest_run_logs_and_no_one_elses_files() {
        let dir = std::env::temp_dir().join(format!("observer-log-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..12 { std::fs::write(dir.join(format!("app-{i:010}.log")), "x").unwrap(); }
        std::fs::write(dir.join("app-notes.log"), "mine").unwrap();
        RunLog::open(&dir).line("hello");
        let names: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        assert_eq!(names.iter().filter(|n| is_run_log(n)).count(), KEEP_RUN_LOGS);
        assert!(names.contains(&"app-notes.log".to_string()) && !names.contains(&"app-0000000002.log".to_string()));
        let newest = names.iter().filter(|n| is_run_log(n)).max().unwrap();
        assert!(std::fs::read_to_string(dir.join(newest)).unwrap().contains("hello"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[cfg(windows)]
fn open_external(url: &str) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let wide = |s: &str| std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let (verb, target) = (wide("open"), wide(url));
    // SAFETY: both strings are NUL-terminated UTF-16 that outlive the call; the other pointers may be null.
    unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), target.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL); }
}

#[cfg(not(windows))]
fn open_external(url: &str) {
    let _ = Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" }).arg(url).spawn();
}

fn bin_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("OBSERVER_APP_BIN") { return PathBuf::from(dir); }
    std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)).unwrap_or_else(|| PathBuf::from("."))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            app.manage(AppState { observer: Mutex::new(Observer::default()), paths: Paths { bin: bin_dir(), data } });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" { return; }
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let state = app.state::<AppState>();
                let running = state.observer.lock().map(|mut o| { o.quit_when_stopped = true; o.run.is_some() }).unwrap_or(false);
                if running {
                    // Stopped properly first; `finished` leaves once it has.
                    api.prevent_close();
                    let _ = window.hide();
                    if let Some(room) = app.get_webview_window("room") { let _ = room.hide(); }
                    stop_run(app);
                } else {
                    app.exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![app_info, set_api_key, start, send, stop, open_room, open_data_folder, save_report, check_update, install_update])
        .run(tauri::generate_context!())
        .expect("the app didn't start");
}

#[cfg(windows)]
mod job {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// A Windows job holding a run's processes (the observer, then live-events, which it starts). Every process still in
    /// it ends when it's terminated or dropped, and when this app ends, however it ends.
    pub struct Job(HANDLE);
    // SAFETY: a job handle may be used and closed from any thread.
    unsafe impl Send for Job {}

    impl Job {
        pub fn holding(child: &std::process::Child) -> Option<Job> {
            // SAFETY: plain Win32 calls on handles this function owns (the job) or borrows for the call (the child's).
            unsafe {
                let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if h.is_null() { return None; }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let set = SetInformationJobObject(
                    h, JobObjectExtendedLimitInformation, std::ptr::from_ref(&info).cast(),
                    u32::try_from(std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>()).unwrap_or(0),
                );
                if set == 0 || AssignProcessToJobObject(h, child.as_raw_handle() as HANDLE) == 0 {
                    CloseHandle(h);
                    return None;
                }
                Some(Job(h))
            }
        }

        pub fn terminate(&self) {
            // SAFETY: the handle is open until drop.
            unsafe { TerminateJobObject(self.0, 1); }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: closed once, here.
            unsafe { CloseHandle(self.0); }
        }
    }
}

#[cfg(not(windows))]
mod job {
    pub struct Job;
    impl Job {
        pub fn holding(_: &std::process::Child) -> Option<Job> { None }
        pub fn terminate(&self) {}
    }
}
