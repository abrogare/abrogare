use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;

pub const DESKTOP_READY_PREFIX: &str = "ABROGARE_DESKTOP_READY ";
pub const DESKTOP_CMD_PREFIX: &str = "ABROGARE_DESKTOP_CMD ";
pub const DESKTOP_RES_PREFIX: &str = "ABROGARE_DESKTOP_RES ";
pub const RELEASES_PAGE_URL: &str = "https://github.com/abrogare/abrogare/releases/latest";
const STARTUP_READINESS_TIMEOUT: Duration = Duration::from_secs(20);
const HEALTH_POLL_DEADLINE: Duration = Duration::from_secs(15);
const HEALTH_PROBE_TIMEOUT: Duration = Duration::from_millis(800);
const SHUTDOWN_GRACE_PERIOD: Duration = Duration::from_secs(3);

#[derive(Debug, Deserialize)]
struct ReadyPayload {
    host: String,
    port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct DesktopControlCmd {
    pub id: String,
    pub cmd: String,
}

#[derive(Debug, Serialize)]
struct DesktopControlRes {
    id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Strictly validates framed control commands emitted by `desktop-host.js`.
/// Allowlists ONLY `check_update` and `install_update` — all other commands are
/// rejected fail-closed.
pub fn parse_desktop_control_cmd(line: &str) -> Result<DesktopControlCmd, String> {
    let trimmed = line.trim();
    let json_part = trimmed
        .strip_prefix(DESKTOP_CMD_PREFIX)
        .ok_or_else(|| "Missing desktop control command prefix".to_string())?;
    let payload: DesktopControlCmd =
        serde_json::from_str(json_part).map_err(|e| format!("Invalid control JSON: {e}"))?;
    if payload.id.trim().is_empty() || payload.id.len() > 128 {
        return Err("Invalid control command id".to_string());
    }
    match payload.cmd.as_str() {
        "check_update" | "install_update" => Ok(payload),
        other => Err(format!("Unsupported desktop control command: {other}")),
    }
}

pub fn format_desktop_control_response(
    id: &str,
    ok: bool,
    data: Option<serde_json::Value>,
    error: Option<String>,
) -> String {
    let res = DesktopControlRes {
        id: id.to_string(),
        ok,
        data,
        error,
    };
    let json = serde_json::to_string(&res).unwrap_or_else(|_| {
        format!(
            r#"{{"id":"{}","ok":false,"error":"Failed to serialize response"}}"#,
            id
        )
    });
    format!("{DESKTOP_RES_PREFIX}{json}\n")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavigationDecision {
    AllowLocal,
    OpenExternalBrowser,
    Block,
}

/// Strictly validates the framed readiness line emitted by `desktop-host.js`.
/// Accepts only loopback host `127.0.0.1` and a valid non-zero TCP port.
pub fn parse_readiness_line(line: &str) -> Result<u16, String> {
    let trimmed = line.trim();
    let json_part = trimmed
        .strip_prefix(DESKTOP_READY_PREFIX)
        .ok_or_else(|| "Missing desktop readiness prefix".to_string())?;
    let payload: ReadyPayload =
        serde_json::from_str(json_part).map_err(|e| format!("Invalid readiness JSON: {e}"))?;
    if payload.host != "127.0.0.1" {
        return Err(format!(
            "Refusing non-loopback desktop server host: {}",
            payload.host
        ));
    }
    if payload.port == 0 {
        return Err("Refusing zero desktop server port".to_string());
    }
    Ok(payload.port)
}

/// Classifies every WebView navigation or popup request against our strict
/// single-origin loopback boundary.
/// - Local navigation is permitted ONLY to `http://127.0.0.1:<allowed_port>`.
/// - External handoff via `tauri-plugin-opener` is permitted ONLY for:
///   - validated non-loopback `https://` URLs (broker portals, regulator links), and
///   - well-formed `mailto:` links with a non-empty recipient (zero-credential opt-out drafts).
/// - Every other scheme (`file:`, `javascript:`, `data:`, `http://` external,
///   `localhost` or other loopback ports) is blocked fail-closed.
pub fn classify_navigation(url: &Url, allowed_port: u16) -> NavigationDecision {
    match url.scheme() {
        "http" => {
            let is_exact_loopback = url.host_str() == Some("127.0.0.1")
                && url.port_or_known_default() == Some(allowed_port)
                && url.username().is_empty()
                && url.password().is_none();
            if is_exact_loopback {
                NavigationDecision::AllowLocal
            } else {
                NavigationDecision::Block
            }
        }
        "https" => match url.host_str() {
            Some(host) if !host.is_empty() && !is_loopback_host(host) => {
                NavigationDecision::OpenExternalBrowser
            }
            _ => NavigationDecision::Block,
        },
        "mailto" => {
            let recipient = url.path().trim();
            let valid_recipient = !recipient.is_empty()
                && recipient.contains('@')
                && !url.as_str().chars().any(|c| c.is_control());
            if valid_recipient {
                NavigationDecision::OpenExternalBrowser
            } else {
                NavigationDecision::Block
            }
        }
        _ => NavigationDecision::Block,
    }
}

fn is_loopback_host(host: &str) -> bool {
    let lower = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") {
        return true;
    }
    match lower.parse::<IpAddr>() {
        Ok(ip) => ip.is_loopback() || ip.is_unspecified(),
        Err(_) => false,
    }
}

/// Zero-dependency stdlib HTTP/1.1 liveness check against `GET /api/health` on
/// `127.0.0.1:<port>`. Requires HTTP 200 and `"status":"ok"` in the body.
pub fn check_health_http(port: u16, timeout: Duration) -> Result<(), String> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("Health connect failed on 127.0.0.1:{port}: {e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let request = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| format!("Health write failed: {e}"))?;

    let mut response = String::new();
    let mut buf = [0u8; 1024];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                response.push_str(&String::from_utf8_lossy(&buf[..n]));
                if response.len() > 8192 {
                    break;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {
                return Err("Health read timed out".to_string());
            }
            Err(e) => return Err(format!("Health read failed: {e}")),
        }
    }

    let status_line = response.lines().next().unwrap_or_default();
    if !status_line.starts_with("HTTP/1.1 200") && !status_line.starts_with("HTTP/1.0 200") {
        return Err(format!("Unexpected health status: {status_line}"));
    }
    if !response.contains("\"status\":\"ok\"") && !response.contains("\"status\": \"ok\"") {
        return Err("Health payload did not report status=ok".to_string());
    }
    Ok(())
}

fn wait_for_health(port: u16, deadline: Duration) -> Result<(), String> {
    let start = Instant::now();
    let mut last_err = String::from("Health check did not run");
    while start.elapsed() < deadline {
        match check_health_http(port, HEALTH_PROBE_TIMEOUT) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = err;
                std::thread::sleep(Duration::from_millis(120));
            }
        }
    }
    Err(format!(
        "Local Abrogare server failed health check within {}s: {last_err}",
        deadline.as_secs()
    ))
}

#[cfg(windows)]
struct WindowsJobGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for WindowsJobGuard {}

#[cfg(windows)]
impl WindowsJobGuard {
    fn create_kill_on_close() -> Result<Self, String> {
        use std::mem::{size_of, zeroed};
        use std::ptr::null;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let handle = unsafe { CreateJobObjectW(null(), null()) };
        if handle.is_null() {
            return Err("Failed to create Windows Job Object for process supervision".to_string());
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(handle);
            }
            return Err("Failed to configure JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE".to_string());
        }
        Ok(Self { handle })
    }

    fn assign_child(&self, child: &Child) -> Result<(), String> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;

        let ok = unsafe { AssignProcessToJobObject(self.handle, child.as_raw_handle() as _) };
        if ok == 0 {
            return Err("Failed to assign Abrogare server process to Windows Job Object".to_string());
        }
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for WindowsJobGuard {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

struct ManagedChild {
    child: Child,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    #[cfg(windows)]
    _job: WindowsJobGuard,
}

#[derive(Clone, Default)]
pub struct ChildSupervisor {
    inner: Arc<Mutex<Option<ManagedChild>>>,
}

/// Strips Windows extended-length verbatim path prefixes (`\\?\` and `\\?\UNC\`)
/// returned by `std::fs::canonicalize()` and Tauri 2's `resource_dir()`.
/// Node.js v22 on Windows fails in `fs.realpathSync()` with `EISDIR: lstat 'C:'`
/// when its entry script path begins with `\\?\`.
pub fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    let Some(raw) = path.to_str() else {
        return path.to_path_buf();
    };
    if let Some(unc_rest) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc_rest}"));
    }
    if let Some(drive_rest) = raw.strip_prefix(r"\\?\") {
        let bytes = drive_rest.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            return PathBuf::from(drive_rest);
        }
    }
    path.to_path_buf()
}

impl ChildSupervisor {
    pub fn spawn_and_wait_ready(
        &self,
        node_bin: &Path,
        entry_script: &Path,
        data_dir: &Path,
    ) -> Result<u16, String> {
        self.spawn_and_wait_ready_with_app(node_bin, entry_script, data_dir, None)
    }

    pub fn spawn_and_wait_ready_with_app(
        &self,
        node_bin: &Path,
        entry_script: &Path,
        data_dir: &Path,
        app_handle: Option<AppHandle>,
    ) -> Result<u16, String> {
        let node_bin = strip_windows_verbatim_prefix(node_bin);
        let entry_script = strip_windows_verbatim_prefix(entry_script);
        let data_dir = strip_windows_verbatim_prefix(data_dir);
        let mut cmd = Command::new(&node_bin);
        cmd.arg(&entry_script)
            .arg("--wait-for-go")
            .env("ABROGARE_DATA_DIR", &data_dir)
            .env("ABROGARE_TLS", "off")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        #[cfg(windows)]
        let job = WindowsJobGuard::create_kill_on_close()?;

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn local Node runtime ({}): {e}", node_bin.display()))?;

        #[cfg(windows)]
        if let Err(err) = job.assign_child(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err);
        }

        // Release the child only after OS process-tree containment is active.
        let child_stdin = if let Some(mut stdin) = child.stdin.take() {
            if let Err(err) = stdin.write_all(b"GO\n").and_then(|_| stdin.flush()) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Failed to write GO handshake to server: {err}"));
            }
            Arc::new(Mutex::new(Some(stdin)))
        } else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Failed to capture server stdin pipe".to_string());
        };

        let stdout = match child.stdout.take() {
            Some(s) => s,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Failed to capture server stdout pipe".to_string());
            }
        };

        let (tx, rx) = std::sync::mpsc::channel::<Result<u16, String>>();
        let control_supervisor = self.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            let mut ready_sent = false;
            for line_res in reader.lines() {
                match line_res {
                    Ok(line) => {
                        if !ready_sent && line.trim_start().starts_with(DESKTOP_READY_PREFIX) {
                            let _ = tx.send(parse_readiness_line(&line));
                            ready_sent = true;
                            continue;
                        }
                        if ready_sent && line.trim_start().starts_with(DESKTOP_CMD_PREFIX) {
                            if let (Ok(cmd), Some(app)) =
                                (parse_desktop_control_cmd(&line), app_handle.clone())
                            {
                                let sup = control_supervisor.clone();
                                tauri::async_runtime::spawn(async move {
                                    handle_desktop_control_command(app, sup, cmd).await;
                                });
                            }
                        }
                    }
                    Err(err) => {
                        if !ready_sent {
                            let _ = tx.send(Err(format!("Failed reading server stdout: {err}")));
                        }
                        return;
                    }
                }
            }
            if !ready_sent {
                let _ = tx.send(Err("Server exited before emitting readiness signal".to_string()));
            }
        });

        {
            let mut slot = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            *slot = Some(ManagedChild {
                child,
                stdin: child_stdin,
                #[cfg(windows)]
                _job: job,
            });
        }

        let port = match rx.recv_timeout(STARTUP_READINESS_TIMEOUT) {
            Ok(Ok(port)) => port,
            Ok(Err(err)) => {
                self.shutdown();
                return Err(err);
            }
            Err(_) => {
                self.shutdown();
                return Err(format!(
                    "Local Abrogare server did not become ready within {}s",
                    STARTUP_READINESS_TIMEOUT.as_secs()
                ));
            }
        };

        if let Err(err) = wait_for_health(port, HEALTH_POLL_DEADLINE) {
            self.shutdown();
            return Err(err);
        }

        Ok(port)
    }

    /// Writes a framed control-channel response line to the managed Node child's stdin.
    /// Never holds the outer supervisor mutex across I/O so `shutdown()` cannot deadlock.
    pub fn write_control_line(&self, line: &str) {
        let stdin_arc = {
            let slot = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            slot.as_ref().map(|m| Arc::clone(&m.stdin))
        };
        if let Some(stdin_arc) = stdin_arc {
            let mut guard = stdin_arc.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(stdin) = guard.as_mut() {
                let _ = stdin.write_all(line.as_bytes());
                let _ = stdin.flush();
            }
        }
    }

    /// Idempotently stops the managed Node child and its entire process tree
    /// within a bounded time budget.
    pub fn shutdown(&self) {
        let managed = {
            let mut slot = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            slot.take()
        };
        let Some(mut managed) = managed else {
            return;
        };

        // Close stdin first to signal graceful shutdown to desktop-host.js.
        {
            let mut stdin_guard = managed.stdin.lock().unwrap_or_else(|p| p.into_inner());
            drop(stdin_guard.take());
        }

        #[cfg(unix)]
        {
            let pgid = managed.child.id() as libc::pid_t;
            if pgid > 0 {
                unsafe {
                    libc::kill(-pgid, libc::SIGTERM);
                }
            }
        }

        let deadline = Instant::now() + SHUTDOWN_GRACE_PERIOD;
        let mut leader_exited = false;
        while Instant::now() < deadline {
            match managed.child.try_wait() {
                Ok(Some(_)) => {
                    leader_exited = true;
                    break;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }

        // Always terminate any remaining members of the child's process group on Unix,
        // even if the Node leader exited cleanly after SIGTERM (prevents orphaned
        // Chromium/solver descendants). ESRCH when the group is already empty is harmless.
        #[cfg(unix)]
        {
            let pgid = managed.child.id() as libc::pid_t;
            if pgid > 0 {
                unsafe {
                    libc::kill(-pgid, libc::SIGKILL);
                }
            }
        }

        if !leader_exited {
            let _ = managed.child.kill();
            let _ = managed.child.wait();
        }
        // On Windows, dropping `managed._job` closes the Job Object handle and
        // immediately terminates any remaining descendant processes.
    }
}

fn ensure_private_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve OS per-user app data directory: {e}"))?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create app data directory ({}): {e}", dir.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| {
            format!(
                "Failed to enforce owner-only 0700 permissions on app data directory ({}): {e}",
                dir.display()
            )
        })?;
    }

    Ok(strip_windows_verbatim_prefix(&dir))
}

fn resolve_runtime_paths(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let resource_dir = strip_windows_verbatim_prefix(
        &app.path()
            .resource_dir()
            .map_err(|e| format!("Failed to resolve Tauri resource directory: {e}"))?,
    );

    #[cfg(windows)]
    let bundled_node = resource_dir.join("resources").join("node").join("node.exe");
    #[cfg(not(windows))]
    let bundled_node = resource_dir.join("resources").join("node").join("node");

    let node_bin = if bundled_node.is_file() {
        bundled_node
    } else if let Ok(env_node) = std::env::var("ABROGARE_NODE_BIN") {
        PathBuf::from(env_node)
    } else {
        PathBuf::from("node")
    };

    let bundled_entry = resource_dir
        .join("resources")
        .join("app")
        .join("apps")
        .join("web")
        .join("dist")
        .join("desktop-host.js");

    if bundled_entry.is_file() {
        return Ok((node_bin, bundled_entry));
    }

    // Development fallback when launched via `cargo tauri dev` inside the repo.
    let dev_entry = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("web")
        .join("dist")
        .join("desktop-host.js");
    if dev_entry.is_file() {
        return Ok((node_bin, dev_entry));
    }

    Err(format!(
        "Packaged Abrogare desktop-host entry point not found at {}",
        bundled_entry.display()
    ))
}

async fn handle_desktop_control_command(
    app: AppHandle,
    supervisor: ChildSupervisor,
    req: DesktopControlCmd,
) {
    let current_version = app.package_info().version.to_string();
    match req.cmd.as_str() {
        "check_update" => {
            let updater = match app.updater() {
                Ok(u) => u,
                Err(err) => {
                    let line = format_desktop_control_response(
                        &req.id,
                        false,
                        None,
                        Some(format!("Updater unavailable: {err}")),
                    );
                    supervisor.write_control_line(&line);
                    return;
                }
            };
            match updater.check().await {
                Ok(Some(update)) => {
                    let release_url = format!(
                        "https://github.com/abrogare/abrogare/releases/tag/v{}",
                        update.version
                    );
                    let data = serde_json::json!({
                        "currentVersion": current_version,
                        "latestVersion": update.version,
                        "updateAvailable": true,
                        "canSelfUpdate": true,
                        "notes": update.body,
                        "publishedAt": update.date.map(|d| d.to_string()),
                        "releaseUrl": release_url,
                    });
                    let line = format_desktop_control_response(&req.id, true, Some(data), None);
                    supervisor.write_control_line(&line);
                }
                Ok(None) => {
                    let data = serde_json::json!({
                        "currentVersion": current_version,
                        "latestVersion": current_version,
                        "updateAvailable": false,
                        "canSelfUpdate": false,
                        "notes": serde_json::Value::Null,
                        "publishedAt": serde_json::Value::Null,
                        "releaseUrl": RELEASES_PAGE_URL,
                    });
                    let line = format_desktop_control_response(&req.id, true, Some(data), None);
                    supervisor.write_control_line(&line);
                }
                Err(err) => {
                    let line = format_desktop_control_response(
                        &req.id,
                        false,
                        None,
                        Some(format!("Updater check failed: {err}")),
                    );
                    supervisor.write_control_line(&line);
                }
            }
        }
        "install_update" => {
            let updater = match app.updater() {
                Ok(u) => u,
                Err(err) => {
                    let line = format_desktop_control_response(
                        &req.id,
                        false,
                        None,
                        Some(format!("Updater unavailable: {err}")),
                    );
                    supervisor.write_control_line(&line);
                    return;
                }
            };
            match updater.check().await {
                Ok(None) => {
                    let data = serde_json::json!({
                        "status": "up_to_date",
                        "version": current_version,
                        "message": format!("Abrogare v{current_version} is already up to date."),
                    });
                    let line = format_desktop_control_response(&req.id, true, Some(data), None);
                    supervisor.write_control_line(&line);
                }
                Ok(Some(update)) => {
                    let next_version = update.version.clone();
                    match update.download(|_, _| {}, || {}).await {
                        Ok(bytes) => {
                            let data = serde_json::json!({
                                "status": "installing",
                                "version": next_version,
                                "message": "Signature verified — installing update and restarting Abrogare...",
                            });
                            let line =
                                format_desktop_control_response(&req.id, true, Some(data), None);
                            supervisor.write_control_line(&line);
                            // Allow the HTTP response to flush to the WebView before shutting down
                            // the Node sidecar so Windows NSIS never hits a locked node.exe.
                            std::thread::sleep(Duration::from_millis(150));
                            supervisor.shutdown();
                            if let Err(err) = update.install(bytes) {
                                app.dialog()
                                    .message(format!("Update installation failed: {err}"))
                                    .title("Abrogare Update Failed")
                                    .kind(MessageDialogKind::Error)
                                    .show(|_| {});
                                return;
                            }
                            app.restart();
                        }
                        Err(err) => {
                            let line = format_desktop_control_response(
                                &req.id,
                                false,
                                None,
                                Some(format!("Update download or signature verification failed: {err}")),
                            );
                            supervisor.write_control_line(&line);
                        }
                    }
                }
                Err(err) => {
                    let line = format_desktop_control_response(
                        &req.id,
                        false,
                        None,
                        Some(format!("Could not verify update manifest: {err}")),
                    );
                    supervisor.write_control_line(&line);
                }
            }
        }
        other => {
            let line = format_desktop_control_response(
                &req.id,
                false,
                None,
                Some(format!("Unsupported command: {other}")),
            );
            supervisor.write_control_line(&line);
        }
    }
}

async fn run_tray_update_check(app: AppHandle, supervisor: ChildSupervisor) {
    let current_version = app.package_info().version.to_string();
    let updater = match app.updater() {
        Ok(u) => u,
        Err(err) => {
            app.dialog()
                .message(format!(
                    "Unable to initialize the Abrogare updater: {err}\n\nYou can check GitHub Releases manually."
                ))
                .title("Abrogare Updates")
                .kind(MessageDialogKind::Warning)
                .show(|_| {});
            return;
        }
    };

    match updater.check().await {
        Ok(Some(update)) => {
            let next_version = update.version.clone();
            let notes_preview = update
                .body
                .as_deref()
                .map(|b| {
                    let trimmed = b.trim();
                    if trimmed.chars().count() > 500 {
                        let clipped: String = trimmed.chars().take(500).collect();
                        format!("\n\n{clipped}...")
                    } else if trimmed.is_empty() {
                        String::new()
                    } else {
                        format!("\n\n{trimmed}")
                    }
                })
                .unwrap_or_default();
            let prompt = format!(
                "Abrogare v{next_version} is available (installed: v{current_version}).\n\nDownload, verify its Ed25519 signature, and restart Abrogare now?{notes_preview}"
            );
            let app_for_install = app.clone();
            let sup_for_install = supervisor.clone();
            app.dialog()
                .message(prompt)
                .title("Abrogare Update Available")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Install & Restart".to_string(),
                    "Later".to_string(),
                ))
                .show(move |accepted| {
                    if !accepted {
                        return;
                    }
                    tauri::async_runtime::spawn(async move {
                        match update.download(|_, _| {}, || {}).await {
                            Ok(bytes) => {
                                sup_for_install.shutdown();
                                if let Err(err) = update.install(bytes) {
                                    app_for_install
                                        .dialog()
                                        .message(format!("Update installation failed: {err}"))
                                        .title("Abrogare Update Failed")
                                        .kind(MessageDialogKind::Error)
                                        .show(|_| {});
                                    return;
                                }
                                app_for_install.restart();
                            }
                            Err(err) => {
                                app_for_install
                                    .dialog()
                                    .message(format!(
                                        "Update download or signature verification failed: {err}"
                                    ))
                                    .title("Abrogare Update Failed")
                                    .kind(MessageDialogKind::Error)
                                    .show(|_| {});
                            }
                        }
                    });
                });
        }
        Ok(None) => {
            app.dialog()
                .message(format!(
                    "Abrogare v{current_version} is up to date."
                ))
                .title("Abrogare Updates")
                .kind(MessageDialogKind::Info)
                .show(|_| {});
        }
        Err(err) => {
            let app_for_browser = app.clone();
            app.dialog()
                .message(format!(
                    "Could not fetch the signed update manifest ({err}).\n\nOpen the official Abrogare GitHub Releases page in your browser instead?"
                ))
                .title("Abrogare Updates")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Open GitHub Releases".to_string(),
                    "Close".to_string(),
                ))
                .show(move |open_browser| {
                    if open_browser {
                        let _ = app_for_browser
                            .opener()
                            .open_url(RELEASES_PAGE_URL, None::<&str>);
                    }
                });
        }
    }
}

fn setup_tray(app: &AppHandle, supervisor: ChildSupervisor) -> Result<(), tauri::Error> {
    let show_item = MenuItem::with_id(app, "show", "Show Abrogare", true, None::<&str>)?;
    let update_item =
        MenuItem::with_id(app, "check_updates", "Check for Updates…", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit Abrogare", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &update_item, &quit_item])?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("Abrogare — Privacy as a Right")
        .on_menu_event(move |app_handle, event| match event.id.as_ref() {
            "show" => {
                if let Some(window) = app_handle.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            "check_updates" => {
                let handle = app_handle.clone();
                let sup = supervisor.clone();
                tauri::async_runtime::spawn(async move {
                    run_tray_update_check(handle, sup).await;
                });
            }
            "quit" => {
                supervisor.shutdown();
                app_handle.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                if let Some(window) = tray.app_handle().get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

pub fn run() {
    let supervisor = ChildSupervisor::default();
    let supervisor_for_setup = supervisor.clone();
    let supervisor_for_events = supervisor.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            let handle = app.handle().clone();
            let data_dir = ensure_private_data_dir(&handle)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            let (node_bin, entry_script) = resolve_runtime_paths(&handle)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::NotFound, e))?;

            let port = supervisor_for_setup
                .spawn_and_wait_ready_with_app(
                    &node_bin,
                    &entry_script,
                    &data_dir,
                    Some(handle.clone()),
                )
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            setup_tray(&handle, supervisor_for_setup.clone())?;

            let local_url: Url = format!("http://127.0.0.1:{port}")
                .parse()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("{e}")))?;

            let nav_handle = handle.clone();
            let popup_handle = handle.clone();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(local_url))
                .title("Abrogare — Privacy as a Right")
                .inner_size(1280.0, 860.0)
                .min_inner_size(900.0, 620.0)
                .on_navigation(move |target| match classify_navigation(target, port) {
                    NavigationDecision::AllowLocal => true,
                    NavigationDecision::OpenExternalBrowser => {
                        let _ = nav_handle.opener().open_url(target.as_str(), None::<&str>);
                        false
                    }
                    NavigationDecision::Block => false,
                })
                .on_new_window(move |target, _features| {
                    if classify_navigation(&target, port) == NavigationDecision::OpenExternalBrowser {
                        let _ = popup_handle.opener().open_url(target.as_str(), None::<&str>);
                    }
                    NewWindowResponse::Deny
                })
                .build()?;

            let close_supervisor = supervisor_for_setup.clone();
            let close_handle = handle.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { .. } = event {
                    close_supervisor.shutdown();
                    close_handle.exit(0);
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Failed to build Abrogare desktop application");

    app.run(move |_app_handle, event| match event {
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            supervisor_for_events.shutdown();
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn parses_valid_loopback_readiness_line() {
        let port = parse_readiness_line(
            r#"ABROGARE_DESKTOP_READY {"host":"127.0.0.1","port":54321}"#,
        )
        .expect("valid readiness frame must parse");
        assert_eq!(port, 54321);
    }

    #[test]
    fn rejects_non_loopback_or_malformed_readiness_lines() {
        assert!(parse_readiness_line(
            r#"ABROGARE_DESKTOP_READY {"host":"0.0.0.0","port":54321}"#
        )
        .is_err());
        assert!(parse_readiness_line(
            r#"ABROGARE_DESKTOP_READY {"host":"127.0.0.1","port":0}"#
        )
        .is_err());
        assert!(parse_readiness_line(r#"{"host":"127.0.0.1","port":4173}"#).is_err());
    }

    #[test]
    fn enforces_strict_loopback_and_external_https_navigation_policy() {
        let allowed_port = 51923;

        let local_root = Url::parse("http://127.0.0.1:51923/").unwrap();
        assert_eq!(
            classify_navigation(&local_root, allowed_port),
            NavigationDecision::AllowLocal
        );

        let local_api = Url::parse("http://127.0.0.1:51923/directory.html?q=spokeo").unwrap();
        assert_eq!(
            classify_navigation(&local_api, allowed_port),
            NavigationDecision::AllowLocal
        );

        // Wrong loopback port or alternate host must be blocked fail-closed.
        let wrong_port = Url::parse("http://127.0.0.1:4173/").unwrap();
        assert_eq!(
            classify_navigation(&wrong_port, allowed_port),
            NavigationDecision::Block
        );
        let localhost_host = Url::parse("http://localhost:51923/").unwrap();
        assert_eq!(
            classify_navigation(&localhost_host, allowed_port),
            NavigationDecision::Block
        );

        // Broker opt-out portals, regulator links, and zero-credential mailto drafts open externally.
        let broker_portal = Url::parse("https://www.spokeo.com/optout").unwrap();
        assert_eq!(
            classify_navigation(&broker_portal, allowed_port),
            NavigationDecision::OpenExternalBrowser
        );
        let mailto_draft =
            Url::parse("mailto:privacy@example.com?subject=Statutory%20Deletion%20Request").unwrap();
        assert_eq!(
            classify_navigation(&mailto_draft, allowed_port),
            NavigationDecision::OpenExternalBrowser
        );

        // Dangerous schemes, malformed mailto, external plaintext HTTP, and HTTPS loopback are blocked.
        for blocked in [
            "http://example.com/optout",
            "https://127.0.0.1:51923/",
            "https://localhost/admin",
            "mailto:",
            "mailto:not-an-address",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<h1>x</h1>",
        ] {
            let parsed = Url::parse(blocked).unwrap();
            assert_eq!(
                classify_navigation(&parsed, allowed_port),
                NavigationDecision::Block,
                "expected {blocked} to be blocked"
            );
        }
    }

    #[test]
    fn health_probe_accepts_200_ok_and_rejects_non_200() {
        let ok_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let ok_port = ok_listener.local_addr().unwrap().port();
        let ok_handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = ok_listener.accept() {
                let mut req = [0u8; 512];
                let _ = stream.read(&mut req);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"status\":\"ok\",\"service\":\"abrogare-web\"}",
                );
            }
        });
        assert!(check_health_http(ok_port, Duration::from_secs(2)).is_ok());
        ok_handle.join().unwrap();

        let bad_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let bad_port = bad_listener.local_addr().unwrap().port();
        let bad_handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = bad_listener.accept() {
                let mut req = [0u8; 512];
                let _ = stream.read(&mut req);
                let _ = stream.write_all(b"HTTP/1.1 503 Service Unavailable\r\n\r\n{}");
            }
        });
        assert!(check_health_http(bad_port, Duration::from_secs(2)).is_err());
        bad_handle.join().unwrap();
    }

    #[test]
    fn strips_windows_verbatim_path_prefixes_for_node_compat() {
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(
                r"\\?\C:\ProgramData\Abrogare\app\apps\web\dist\desktop-host.js"
            )),
            PathBuf::from(
                r"C:\ProgramData\Abrogare\app\apps\web\dist\desktop-host.js"
            )
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\fileserver\share\Abrogare")),
            PathBuf::from(r"\\fileserver\share\Abrogare")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"C:\ProgramData\Abrogare")),
            PathBuf::from(r"C:\ProgramData\Abrogare")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new("/usr/local/lib/abrogare/desktop-host.js")),
            PathBuf::from("/usr/local/lib/abrogare/desktop-host.js")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\Volume{1234}\foo")),
            PathBuf::from(r"\\?\Volume{1234}\foo")
        );
    }

    #[test]
    fn parses_allowlisted_desktop_control_commands_and_rejects_others() {
        let check = parse_desktop_control_cmd(
            r#"ABROGARE_DESKTOP_CMD {"id":"req-1","cmd":"check_update"}"#,
        )
        .expect("check_update must parse");
        assert_eq!(check.id, "req-1");
        assert_eq!(check.cmd, "check_update");

        let install = parse_desktop_control_cmd(
            r#"ABROGARE_DESKTOP_CMD {"id":"req-2","cmd":"install_update"}"#,
        )
        .expect("install_update must parse");
        assert_eq!(install.cmd, "install_update");

        assert!(parse_desktop_control_cmd(
            r#"ABROGARE_DESKTOP_CMD {"id":"req-3","cmd":"exec_shell"}"#
        )
        .is_err());
        assert!(parse_desktop_control_cmd(
            r#"ABROGARE_DESKTOP_CMD {"id":"","cmd":"check_update"}"#
        )
        .is_err());
        assert!(parse_desktop_control_cmd(r#"{"id":"req-4","cmd":"check_update"}"#).is_err());

        let formatted = format_desktop_control_response(
            "req-1",
            true,
            Some(serde_json::json!({ "updateAvailable": false })),
            None,
        );
        assert!(formatted.starts_with(DESKTOP_RES_PREFIX));
        assert!(formatted.ends_with('\n'));
    }

    #[test]
    fn spawn_and_wait_ready_handles_canonicalized_desktop_host_path() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let staged_entry = manifest_dir
            .join("resources")
            .join("app")
            .join("apps")
            .join("web")
            .join("dist")
            .join("desktop-host.js");
        if !staged_entry.is_file() {
            return;
        }
        #[cfg(windows)]
        let staged_node = manifest_dir.join("resources").join("node").join("node.exe");
        #[cfg(not(windows))]
        let staged_node = manifest_dir.join("resources").join("node").join("node");
        assert!(
            staged_node.is_file(),
            "staged node runtime missing at {}",
            staged_node.display()
        );

        // On Windows, `std::fs::canonicalize()` produces a `\\?\` verbatim path matching
        // Tauri 2's `app.path().resource_dir()`, verifying Node 22 boots cleanly without EISDIR.
        let canonical_node = std::fs::canonicalize(&staged_node).expect("canonicalize node");
        let canonical_entry = std::fs::canonicalize(&staged_entry).expect("canonicalize entry");
        let tmp_data = std::env::temp_dir().join(format!(
            "abrogare-desktop-spawn-test-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&tmp_data);
        let canonical_data = std::fs::canonicalize(&tmp_data).expect("canonicalize data dir");

        let supervisor = ChildSupervisor::default();
        let port = supervisor
            .spawn_and_wait_ready(&canonical_node, &canonical_entry, &canonical_data)
            .expect("staged desktop-host must start cleanly even from canonicalized verbatim paths");
        assert!(check_health_http(port, Duration::from_secs(2)).is_ok());
        supervisor.shutdown();
        let _ = std::fs::remove_dir_all(&tmp_data);
    }
}
