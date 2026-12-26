mod activity;
mod diff_routes;
mod receipts;
mod submission_ids;
mod usage;
mod automation;
mod assets;
mod bridge;
mod config;
#[cfg(test)]
mod tests;

use std::{
    collections::HashMap,
    path::{Path as FsPath, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    extract::{
        DefaultBodyLimit, Multipart, Path, Query, Request, State,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    serve::ListenerExt,
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use qrcode::{render::svg, QrCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::{
    fs,
    io::AsyncWriteExt,
    sync::{broadcast, mpsc, Mutex, RwLock},
};
use tower_http::trace::TraceLayer;
use uuid::Uuid;

/// Loopback listen address, overridable for isolated runs (demo screenshots, a second
/// build next to a running daemon). Only loopback addresses are accepted.
fn listen_addr(var: &str, default: &'static str) -> &'static str {
    std::env::var(var)
        .ok()
        .filter(|value| value.starts_with("127.0.0.1:") && value[10..].parse::<u16>().is_ok())
        .map(|value| &*Box::leak(value.into_boxed_str()))
        .unwrap_or(default)
}

static LOCAL_ADDR_CELL: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();
static REMOTE_ADDR_CELL: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();

fn local_addr() -> &'static str { LOCAL_ADDR_CELL.get_or_init(|| listen_addr("PI_COMPANION_ADMIN_ADDR", "127.0.0.1:43721")) }
fn remote_addr() -> &'static str { REMOTE_ADDR_CELL.get_or_init(|| listen_addr("PI_COMPANION_DEVICE_ADDR", "127.0.0.1:43722")) }
const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Close codes sent to paired-device sockets so the UI can explain what happened.
const CLOSE_DISCONNECTED: u16 = 4001;
const CLOSE_REVOKED: u16 = 4003;
/// Wrong pairing codes tolerated per window before every open invitation is withdrawn.
const CODE_FAILURE_LIMIT: usize = 10;
const CODE_FAILURE_WINDOW_SECS: u64 = 600;
const BRIDGE_RECONNECT_GRACE: Duration = Duration::from_secs(30);
const BROWSER_RECEIPT_CAPACITY: usize = 64;

use config::{Settings, StoredDevice};

#[derive(Clone, Debug)]
struct Kick {
    device_id: String,
    code: u16,
    reason: &'static str,
}

#[derive(Clone)]
struct AppState {
    automations: Arc<Mutex<automation::Store>>,
    sessions: Arc<RwLock<HashMap<String, Session>>>,
    /// Identity of each disconnected epoch; lock after sessions to fence cleanup.
    reconnect_epochs: Arc<Mutex<HashMap<String, Arc<()>>>>,
    files: Arc<RwLock<HashMap<String, Vec<TempFile>>>>,
    /// Recent feed per session so reconnecting browsers can catch up.
    activity: Arc<RwLock<activity::ActivityStore>>,
    usage: Arc<Mutex<usage::Store>>,
    /// Delivery status of browser messages; lock after sessions.
    receipts: Arc<Mutex<receipts::Store>>,
    diff_routes: Arc<Mutex<diff_routes::DiffRoutes>>,
    /// Expiring tokens for proxied localhost servers (see bridge.rs).
    bridge: Arc<Mutex<bridge::Registry>>,
    bridge_client: bridge::BridgeClient,
    /// Caps how many bridged responses are relayed at once.
    bridge_permits: Arc<tokio::sync::Semaphore>,
    bridge_socket_permits: Arc<tokio::sync::Semaphore>,
    /// Caps how many live views (a browser each) run at once.
    live_view_permits: Arc<tokio::sync::Semaphore>,
    /// Caps how many bridged files are copied at once.
    bridge_copy_permits: Arc<tokio::sync::Semaphore>,
    pairings: Arc<RwLock<HashMap<String, PairingInvite>>>,
    /// Times of recent wrong pairing-code attempts (brute-force brake).
    code_failures: Arc<Mutex<Vec<u64>>>,
    devices: Arc<RwLock<HashMap<String, StoredDevice>>>,
    /// Open paired-device sockets per device id.
    device_connections: Arc<RwLock<HashMap<String, usize>>>,
    settings: Arc<RwLock<Settings>>,
    env_public_url: Option<String>,
    /// Extra origins allowed on the paired-device surface (PI_COMPANION_ALLOWED_ORIGINS).
    extra_origins: Vec<String>,
    browser_tx: broadcast::Sender<Value>,
    kick_tx: broadcast::Sender<Kick>,
    shutdown_tx: broadcast::Sender<()>,
    temp_root: PathBuf,
    data_dir: PathBuf,
}

impl AppState {
    fn new(persisted: config::Persisted, temp_root: PathBuf, data_dir: PathBuf, env_public_url: Option<String>, extra_origins: Vec<String>) -> Self {
        let settings = persisted.settings.validate().unwrap_or_default();
        let devices = persisted.devices.into_iter().map(|d| (d.id.clone(), d)).collect();
        let (browser_tx, _) = broadcast::channel(1024);
        let (kick_tx, _) = broadcast::channel(64);
        let (shutdown_tx, _) = broadcast::channel(2);
        Self {
            automations: Arc::new(Mutex::new(automation::Store::default())),
            sessions: Arc::new(RwLock::new(HashMap::new())),
            reconnect_epochs: Arc::new(Mutex::new(HashMap::new())),
            files: Arc::new(RwLock::new(HashMap::new())),
            activity: Arc::new(RwLock::new(activity::ActivityStore::default())),
            usage: Arc::new(Mutex::new(usage::Store::default())),
            receipts: Arc::new(Mutex::new(receipts::Store::default())),
            diff_routes: Arc::default(),
            bridge: Arc::new(Mutex::new(bridge::Registry::default())),
            bridge_client: bridge::new_client(),
            bridge_permits: Arc::new(tokio::sync::Semaphore::new(bridge::MAX_CONCURRENT_RELAYS)),
            bridge_socket_permits: Arc::new(tokio::sync::Semaphore::new(bridge::MAX_CONCURRENT_SOCKETS)),
            live_view_permits: Arc::new(tokio::sync::Semaphore::new(bridge::MAX_LIVE_VIEWS)),
            bridge_copy_permits: Arc::new(tokio::sync::Semaphore::new(bridge::MAX_CONCURRENT_COPIES)),
            pairings: Arc::new(RwLock::new(HashMap::new())),
            code_failures: Arc::new(Mutex::new(Vec::new())),
            devices: Arc::new(RwLock::new(devices)),
            device_connections: Arc::new(RwLock::new(HashMap::new())),
            settings: Arc::new(RwLock::new(settings)),
            env_public_url,
            extra_origins,
            browser_tx,
            kick_tx,
            shutdown_tx,
            temp_root,
            data_dir,
        }
    }
}

#[derive(Clone)]
struct Session {
    snapshot: Value,
    command_tx: Option<mpsc::UnboundedSender<Value>>,
}

#[derive(Clone, Serialize)]
struct TempFile {
    source: String,
    id: String,
    name: String,
    path: String,
    size: u64,
    mime: String,
    #[serde(rename = "createdAt")]
    created_at: u64,
    /// Real path a bridged file was copied from. Never sent to browsers.
    #[serde(skip)]
    origin: Option<String>,
}

#[derive(Clone)]
struct PairingInvite {
    expires_at: u64,
    /// The short code shown next to the QR, normalized (8 uppercase hex chars).
    code: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceView {
    id: String,
    name: String,
    paired_at: u64,
    last_seen: u64,
    user_agent: String,
    connected: bool,
    connections: usize,
}

#[derive(Deserialize)]
struct BrowserEnvelope {
    #[serde(rename = "sessionId")]
    session_id: String,
    #[serde(rename = "requestId", default)]
    request_id: Option<String>,
    command: Value,
}


/// Exactly one of `invite` (QR link token) or `code` (short code typed by hand).
#[derive(Deserialize)]
struct PairClaim {
    #[serde(default)]
    invite: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(rename = "deviceName")]
    device_name: String,
}

#[derive(Serialize)]
struct PairingResponse {
    code: String,
    url: String,
    #[serde(rename = "qrSvg")]
    qr_svg: String,
    #[serde(rename = "expiresAt")]
    expires_at: u64,
}

#[derive(Serialize)]
struct PairClaimResponse {
    #[serde(rename = "deviceId")]
    device_id: String,
    token: String,
}

#[derive(Serialize)]
struct SessionsResponse {
    sessions: Vec<Value>,
    #[serde(rename = "usageSnapshots")]
    usage_snapshots: Vec<usage::Snapshot>,
}

#[derive(Serialize)]
struct FilesResponse {
    files: Vec<TempFile>,
}

#[derive(Serialize)]
struct DevicesResponse {
    devices: Vec<DeviceView>,
}

type ApiError = (StatusCode, String);
type ApiResult<T> = Result<T, ApiError>;

#[tokio::main]
async fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("pi-companion-server {VERSION}");
        return;
    }
    // Without RUST_LOG, show this daemon's info logs and other crates' warnings.
    // (EnvFilter's own default is ERROR only, which hid the startup addresses.)
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn,pi_companion_server=info"));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let temp_root = std::env::temp_dir().join("pi-companion");
    fs::create_dir_all(&temp_root).await.expect("create temp root");
    set_private_dir_permissions(&temp_root).await;

    let data_dir = config::data_dir();
    let persisted = config::load(&data_dir).await;
    let env_public_url = std::env::var("PI_COMPANION_PUBLIC_URL")
        .ok()
        .map(|value| value.trim().trim_end_matches('/').to_string())
        .filter(|value| !value.is_empty());
    let extra_origins = std::env::var("PI_COMPANION_ALLOWED_ORIGINS")
        .unwrap_or_default()
        .split(',')
        .filter_map(origin_of)
        .collect();
    let state = AppState::new(persisted, temp_root, data_dir, env_public_url, extra_origins);

    let local = local_router(state.clone());
    let remote = remote_router(state.clone());
    let mut local_shutdown = state.shutdown_tx.subscribe();
    let mut remote_shutdown = state.shutdown_tx.subscribe();

    // Single instance per machine: if the ports are taken, another daemon is already
    // serving (started by another Pi session or manually). Exit quietly instead of panicking.
    let local_listener = match tokio::net::TcpListener::bind(local_addr()).await {
        Ok(listener) => listener,
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
            eprintln!();
            eprintln!("  Pi Companion is already running.");
            eprintln!();
            eprintln!("  Console   http://{}", local_addr());
            eprintln!();
            eprintln!("  Another daemon (often one started automatically by a Pi session) owns the port,");
            eprintln!("  so this one is exiting. To run this build instead, stop the other one first:");
            eprintln!("    macOS/Linux:  pkill -f pi-companion-server");
            eprintln!("    Windows:      taskkill /IM pi-companion-server.exe /F");
            eprintln!();
            return;
        }
        Err(error) => panic!("bind local admin {}: {error}", local_addr()),
    };
    let remote_listener = match tokio::net::TcpListener::bind(remote_addr()).await {
        Ok(listener) => listener,
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
            eprintln!("pi-companion-server: {} is used by another program. Free that port and try again.", remote_addr());
            std::process::exit(1);
        }
        Err(error) => panic!("bind remote surface {}: {error}", remote_addr()),
    };

    // A duplicate process must not rewrite the live daemon's run history either.
    automation::initialize(&state).await.expect("load automation definitions");
    *state.usage.lock().await = usage::load(&state.data_dir).await;
    // Do not execute scheduled jobs until both ports are owned by this daemon.
    let maintenance = state.clone();
    let mut maintenance_shutdown = state.shutdown_tx.subscribe();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        loop { tokio::select! {
            _ = maintenance_shutdown.recv() => { automation::cancel_all(&maintenance).await; break; },
            _ = interval.tick() => { automation::tick(&maintenance).await; auto_archive(&maintenance).await; }
        } }
    });
    print_banner(&state).await;
    tokio::spawn(stop_on_signal(state.shutdown_tx.clone()));

    // Small, latency-sensitive frames (questions, answers, deltas): disable Nagle.
    let (local_result, remote_result) = tokio::join!(
        axum::serve(local_listener.tap_io(|tcp| { let _ = tcp.set_nodelay(true); }), local)
            .with_graceful_shutdown(async move { let _ = local_shutdown.recv().await; }),
        axum::serve(remote_listener.tap_io(|tcp| { let _ = tcp.set_nodelay(true); }), remote)
            .with_graceful_shutdown(async move { let _ = remote_shutdown.recv().await; })
    );
    automation::cancel_all(&state).await;
    bridge::live_profiles_deleted().await;
    local_result.expect("local server failed");
    remote_result.expect("remote server failed");
}

/// Ctrl+C or the service manager: stop like the shutdown endpoint does, so that automation runs and
/// live view browsers end with the daemon. A second signal, or a stop that hangs, exits at once.
async fn stop_on_signal(shutdown: broadcast::Sender<()>) {
    stop_signal().await;
    let _ = shutdown.send(());
    let _ = tokio::time::timeout(Duration::from_secs(6), stop_signal()).await;
    std::process::exit(0);
}

#[cfg(unix)]
async fn stop_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    let Ok(mut terminate) = signal(SignalKind::terminate()) else { return std::future::pending().await };
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = terminate.recv() => {}
    }
}

#[cfg(not(unix))]
async fn stop_signal() {
    if tokio::signal::ctrl_c().await.is_err() {
        std::future::pending::<()>().await;
    }
}

fn local_router(state: AppState) -> Router {
    let guarded = Router::new()
        .merge(automation::router(false))
        .route("/api/context", get(local_context))
        .route("/api/sessions", get(list_sessions))
        .route("/api/sessions/{session_id}", delete(delete_session_local))
        .route("/api/sessions/{session_id}/activity", get(session_activity))
        .route("/api/sessions/{session_id}/submissions", get(session_submissions))
        .route("/api/sessions/{session_id}/files", get(list_files).post(upload_file))
        .route("/api/sessions/{session_id}/files/{file_id}", get(download_file_local).delete(delete_file_local))
        .route("/api/sessions/{session_id}/bridge/file", post(bridge::fetch_file_local))
        .route("/api/sessions/{session_id}/bridge/endpoint", post(bridge::open_endpoint_local))
        .route("/api/sessions/{session_id}/bridge/endpoint/revoke", post(bridge::revoke_endpoint_local))
        .route("/api/sessions/{session_id}/bridge/endpoint/renew", post(bridge::renew_endpoint_local))
        .route("/api/pairing/start", post(start_pairing))
        .route("/api/devices", get(list_devices))
        .route("/api/devices/{device_id}", delete(revoke_device))
        .route("/api/devices/{device_id}/disconnect", post(disconnect_device))
        .route("/api/settings", get(get_settings).put(put_settings))
        .route("/api/shutdown", post(shutdown_daemon))
        .route("/ws/browser", get(browser_ws))
        .route("/ws/live/{token}", get(bridge::live_local))
        .route("/ws/bridge/{session_id}", get(bridge_ws))
        .fallback(get(assets::serve))
        .layer(middleware::from_fn_with_state(state.clone(), require_console_origin))
        .layer(DefaultBodyLimit::max(body_limit()));
    // Bridge proxy routes sit outside the Origin check: sandboxed frames send `Origin: null`
    // and the unguessable endpoint token is their credential.
    Router::new()
        .merge(bridge::router(false))
        .merge(guarded)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

fn remote_router(state: AppState) -> Router {
    let guarded = Router::new()
        .merge(automation::router(true).layer(middleware::from_fn_with_state(state.clone(), automation::authenticate)))
        .route("/api/context", get(remote_context))
        .route("/api/pairing/claim", post(claim_pairing))
        .route("/api/sessions", get(list_sessions_remote))
        .route("/api/sessions/{session_id}", delete(delete_session_remote))
        .route("/api/sessions/{session_id}/activity", get(session_activity_remote))
        .route("/api/sessions/{session_id}/submissions", get(session_submissions_remote))
        .route("/api/sessions/{session_id}/files", get(list_files_remote).post(upload_file_remote))
        .route("/api/sessions/{session_id}/files/{file_id}", get(download_file_remote).delete(delete_file_remote))
        .route("/api/sessions/{session_id}/bridge/file", post(bridge::fetch_file_remote))
        .route("/api/sessions/{session_id}/bridge/endpoint", post(bridge::open_endpoint_remote))
        .route("/api/sessions/{session_id}/bridge/endpoint/revoke", post(bridge::revoke_endpoint_remote))
        .route("/api/sessions/{session_id}/bridge/endpoint/renew", post(bridge::renew_endpoint_remote))
        .route("/ws/browser", get(browser_ws_remote))
        .route("/ws/live/{token}", get(bridge::live_remote))
        .fallback(get(assets::serve))
        .layer(middleware::from_fn_with_state(state.clone(), require_device_origin))
        .layer(DefaultBodyLimit::max(body_limit()));
    Router::new()
        .merge(bridge::router(true))
        .merge(guarded)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

/// Normalized `scheme://host[:port]` of an http(s) URL; default ports dropped.
fn origin_of(url: &str) -> Option<String> {
    let url = url.trim().to_ascii_lowercase();
    let (scheme, rest) = url.split_once("://")?;
    let default_port = match scheme {
        "http" => ":80",
        "https" => ":443",
        _ => return None,
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let authority = authority.strip_suffix(default_port).unwrap_or(authority);
    Some(format!("{scheme}://{authority}"))
}

fn loopback_origins(addr: &str) -> impl Iterator<Item = String> + '_ {
    let port = addr.rsplit(':').next().unwrap_or_default();
    ["127.0.0.1", "localhost", "[::1]"].into_iter().map(move |host| format!("http://{host}:{port}"))
}

/// Origins a paired-device browser may use: the public address and the loopback device port.
async fn device_origins(state: &AppState) -> Vec<String> {
    let mut origins: Vec<String> = loopback_origins(remote_addr()).collect();
    origins.extend(origin_of(&public_url(state).await));
    origins.extend(state.extra_origins.iter().cloned());
    origins
}

fn forbidden_origin() -> Response {
    (StatusCode::FORBIDDEN, "Origin not allowed. Open Pi Companion from its own address.").into_response()
}

/// `None`: no Origin header; `Some(None)`: present but unusable (`null`, non-http).
fn request_origin(request: &Request) -> Option<Option<String>> {
    request.headers().get(header::ORIGIN).map(|value| value.to_str().ok().and_then(origin_of))
}

/// Strict Origin policy for the paired-device surface. A browser always sends Origin on
/// WebSocket upgrades and on POST/DELETE, so those must carry an allowed one; plain GETs
/// (page loads, same-origin fetches) may omit it, but a foreign Origin is always refused.
async fn require_device_origin(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let upgrade = request.headers().contains_key(header::UPGRADE);
    let safe = matches!(*request.method(), Method::GET | Method::HEAD) && !upgrade;
    let allowed = match request_origin(&request) {
        None => safe,
        Some(None) => false,
        Some(Some(origin)) => device_origins(&state).await.contains(&origin),
    };
    if !allowed {
        return forbidden_origin();
    }
    next.run(request).await
}

/// The console has no credentials, so a web page from any other origin must never reach
/// it (cross-site WebSocket would let it steer Pi). Requests without Origin come from
/// non-browser clients such as the Pi bridge and stay allowed.
async fn require_console_origin(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let allowed = match request_origin(&request) {
        None => true,
        Some(None) => false,
        Some(Some(origin)) => loopback_origins(local_addr()).any(|allowed| allowed == origin) || state.extra_origins.contains(&origin),
    };
    if !allowed {
        return forbidden_origin();
    }
    next.run(request).await
}

/// Always printed, independent of RUST_LOG, so `npm run serve` / `cargo run` show where to go.
async fn print_banner(state: &AppState) {
    let public = public_url(state).await;
    let public_note = if state.env_public_url.is_some() {
        "from PI_COMPANION_PUBLIC_URL"
    } else if public == config::DEFAULT_PUBLIC_URL {
        "default, this computer only; set one in Settings"
    } else {
        "from Settings"
    };
    let devices = state.devices.read().await.len();
    println!();
    println!("  Pi Companion v{VERSION}");
    println!();
    println!("  Console          http://{}", local_addr());
    println!("  Paired devices   http://{}", remote_addr());
    println!("  Pairing links    {public}  ({public_note})");
    println!("  Data             {}  ({devices} paired)", state.data_dir.display());
    println!();
    println!("  Open the console in your browser. Press Ctrl+C to stop.");
    println!();
}

fn body_limit() -> usize {
    (config::MAX_UPLOAD_MB_LIMIT as usize) * 1024 * 1024 + 64 * 1024
}

async fn upload_policy(state: &AppState) -> Value {
    let settings = state.settings.read().await;
    serde_json::json!({ "maxUploadMb": settings.max_upload_mb, "allowedUploadTypes": settings.allowed_upload_types })
}

async fn bridge_enabled(state: &AppState) -> bool {
    state.settings.read().await.bridge_enabled
}

async fn local_context(State(state): State<AppState>) -> Json<Value> {
    Json(serde_json::json!({ "remote": false, "version": VERSION, "pid": std::process::id(), "uploadPolicy": upload_policy(&state).await, "bridgeEnabled": bridge_enabled(&state).await }))
}

async fn remote_context(State(state): State<AppState>) -> Json<Value> {
    Json(serde_json::json!({ "remote": true, "version": VERSION, "uploadPolicy": upload_policy(&state).await, "bridgeEnabled": bridge_enabled(&state).await }))
}

/// Local-admin only. Used by the extension to replace an older daemon after a package upgrade.
async fn shutdown_daemon(State(state): State<AppState>) -> StatusCode {
    let _ = state.shutdown_tx.send(());
    StatusCode::NO_CONTENT
}

async fn public_url(state: &AppState) -> String {
    if let Some(url) = &state.env_public_url {
        return url.clone();
    }
    let configured = state.settings.read().await.public_url.clone();
    if configured.is_empty() { config::DEFAULT_PUBLIC_URL.to_string() } else { configured }
}

/// Write settings and device registry to disk. Failures are logged, not fatal.
async fn persist(state: &AppState) {
    let snapshot = config::Persisted {
        settings: state.settings.read().await.clone(),
        devices: state.devices.read().await.values().cloned().collect(),
    };
    if let Err(error) = config::save(&state.data_dir, &snapshot).await {
        tracing::warn!("could not save state: {error}");
    }
}

async fn get_settings(State(state): State<AppState>) -> Json<Value> {
    let settings = state.settings.read().await.clone();
    Json(serde_json::json!({
        "settings": settings,
        "effective": {
            "publicUrl": public_url(&state).await,
            "publicUrlFromEnv": state.env_public_url.is_some(),
        },
        "limits": { "maxUploadMb": config::MAX_UPLOAD_MB_LIMIT },
        "about": {
            "version": VERSION,
            "adminUrl": format!("http://{}", local_addr()),
            "deviceUrl": format!("http://{}", remote_addr()),
            "dataDir": state.data_dir.to_string_lossy(),
            "tempDir": state.temp_root.to_string_lossy(),
        }
    }))
}

async fn put_settings(
    State(state): State<AppState>,
    Json(next): Json<Settings>,
) -> ApiResult<Json<Value>> {
    let valid = next.validate().map_err(|message| (StatusCode::BAD_REQUEST, message))?;
    let bridge_stays_on = valid.bridge_enabled;
    *state.settings.write().await = valid;
    if !bridge_stays_on {
        // Turning it back on later must not revive links issued before.
        state.bridge.lock().await.revoke_all();
    }
    persist(&state).await;
    broadcast(&state, serde_json::json!({ "type": "settings.update" }));
    Ok(get_settings(State(state)).await)
}

async fn cache_session_usage(state: &AppState, session_id: &str) {
    // Serialize cache updates/writes, but never hold the sessions lock during disk I/O.
    let mut store = state.usage.lock().await;
    let snapshot = state.sessions.read().await.get(session_id).map(|s| s.snapshot.clone());
    if let Some(snapshot) = snapshot && store.capture(session_id, &snapshot) {
        if let Err(error) = config::save_json(&state.data_dir, "usage.json", &*store).await {
            tracing::warn!("could not save usage snapshots: {error}");
        }
        // Publish the daemon-owned counters, not just the extension's raw totals.
        broadcast(state, serde_json::json!({ "type": "usage.snapshot", "session": store.snapshot(session_id) }));
    }
}

async fn list_sessions(State(state): State<AppState>) -> Json<SessionsResponse> {
    let sessions = state.sessions.read().await.values().map(|s| s.snapshot.clone()).collect();
    Json(SessionsResponse { sessions, usage_snapshots: state.usage.lock().await.snapshots(false) })
}

async fn list_sessions_remote(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<SessionsResponse>> {
    authorize_device(&state, bearer_token(&headers)?).await?;
    let sessions = state
        .sessions
        .read()
        .await
        .values()
        .filter(|s| s.snapshot.get("remoteEnabled").and_then(Value::as_bool) == Some(true))
        .map(|s| s.snapshot.clone())
        .collect();
    let mut usage_snapshots = state.usage.lock().await.snapshots(true);
    // Re-check current sharing flags even if an update has not reached the cache yet.
    let current = state.sessions.read().await;
    usage_snapshots.retain(|s| current.get(&s.id).is_none_or(|live| live.snapshot["remoteEnabled"] == true));
    Ok(Json(SessionsResponse { sessions, usage_snapshots }))
}

async fn delete_session_local(State(state): State<AppState>, Path(session_id): Path<String>) -> ApiResult<StatusCode> {
    delete_session(&state, &session_id, false).await
}

async fn delete_session_remote(State(state): State<AppState>, Path(session_id): Path<String>, headers: HeaderMap) -> ApiResult<StatusCode> {
    authorize_device(&state, bearer_token(&headers)?).await?;
    delete_session(&state, &session_id, true).await
}

/// Remove only the daemon's record. Pi session history and project files are untouched.
async fn delete_session(state: &AppState, session_id: &str, remote: bool) -> ApiResult<StatusCode> {
    check_session_id(session_id)?;
    let mut sessions = state.sessions.write().await;
    let session = sessions.get(session_id).ok_or((StatusCode::NOT_FOUND, "Session not found.".into()))?;
    if remote && session.snapshot.get("remoteEnabled").and_then(Value::as_bool) != Some(true) {
        return Err((StatusCode::FORBIDDEN, "Remote control is disabled for this session.".into()));
    }
    let status = session.snapshot.get("status").and_then(Value::as_str);
    if session.command_tx.is_some() || !matches!(status, Some("stopped" | "disconnected")) {
        return Err((StatusCode::CONFLICT, "Only disconnected sessions can be archived; active and idle sessions cannot be removed.".into()));
    }
    let remote_enabled = session.snapshot.get("remoteEnabled").and_then(Value::as_bool) == Some(true);
    sessions.remove(session_id);
    state.reconnect_epochs.lock().await.remove(session_id);
    state.receipts.lock().await.remove_session(session_id);
    state.activity.write().await.remove(session_id);
    state.bridge.lock().await.revoke_session(session_id);
    // Keep the lock through publication so a concurrent registration cannot be followed
    // by a stale removal event. No filesystem operation is performed by archiving.
    broadcast(state, serde_json::json!({ "type": "session.removed", "sessionId": session_id, "remoteEnabled": remote_enabled }));
    Ok(StatusCode::NO_CONTENT)
}

async fn require_interactive_session(state: &AppState, id: &str) -> ApiResult<()> {
    if state.sessions.read().await.get(id).is_some_and(|s| s.snapshot.get("readOnly").and_then(Value::as_bool) == Some(true)) {
        return Err((StatusCode::FORBIDDEN, "Automation sessions are read-only; only question answers are supported.".into()));
    }
    Ok(())
}

async fn auto_archive(state: &AppState) {
    let cutoff = now_secs().saturating_sub(7 * 24 * 60 * 60);
    let mut sessions = state.sessions.write().await;
    let ids: Vec<String> = sessions.iter().filter(|(_,s)| s.command_tx.is_none()
        && matches!(s.snapshot.get("status").and_then(Value::as_str), Some("stopped" | "disconnected"))
        && s.snapshot.get("disconnectedAt").and_then(Value::as_u64).is_some_and(|at| at < cutoff))
        .map(|(id,_)| id.clone()).collect();
    for id in ids {
        let session = sessions.remove(&id).unwrap();
        state.reconnect_epochs.lock().await.remove(&id);
        state.receipts.lock().await.remove_session(&id);
        state.activity.write().await.remove(&id);
        state.bridge.lock().await.revoke_session(&id);
        broadcast(state, serde_json::json!({"type":"session.removed","sessionId":id,"remoteEnabled":session.snapshot.get("remoteEnabled").and_then(Value::as_bool)==Some(true)}));
    }
}

async fn list_devices(State(state): State<AppState>) -> Json<DevicesResponse> {
    let connections = state.device_connections.read().await;
    let mut devices: Vec<DeviceView> = state
        .devices
        .read()
        .await
        .values()
        .map(|device| {
            let open = connections.get(&device.id).copied().unwrap_or(0);
            DeviceView {
                id: device.id.clone(),
                name: device.name.clone(),
                paired_at: device.paired_at,
                last_seen: device.last_seen,
                user_agent: device.user_agent.clone(),
                connected: open > 0,
                connections: open,
            }
        })
        .collect();
    devices.sort_by(|a, b| b.connected.cmp(&a.connected).then(b.last_seen.cmp(&a.last_seen)));
    Json(DevicesResponse { devices })
}

async fn start_pairing(State(state): State<AppState>) -> ApiResult<Json<PairingResponse>> {
    let token = Uuid::new_v4().simple().to_string() + &Uuid::new_v4().simple().to_string();
    let compact = Uuid::new_v4().simple().to_string().to_uppercase();
    let code = format!("{}-{}", &compact[0..4], &compact[4..8]);
    let ttl = state.settings.read().await.pairing_ttl_minutes * 60;
    let expires_at = now_secs() + ttl;
    let url = format!("{}/pair?invite={}", public_url(&state).await, token);

    {
        let mut pairings = state.pairings.write().await;
        let now = now_secs();
        pairings.retain(|_, invite| invite.expires_at >= now);
        pairings.insert(token, PairingInvite { expires_at, code: compact[0..8].to_string() });
    }

    let qr_svg = QrCode::new(url.as_bytes())
        .map_err(internal_error)?
        .render::<svg::Color>()
        .min_dimensions(220, 220)
        .build();

    Ok(Json(PairingResponse { code, url, qr_svg, expires_at }))
}

/// Uppercase alphanumerics of a typed code (`ab12-cd34`, `AB12 CD34` → `AB12CD34`).
fn normalize_code(code: &str) -> String {
    code.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_uppercase()).collect()
}

/// Take the invitation a claim refers to. Typed codes are short, so wrong ones are counted:
/// after CODE_FAILURE_LIMIT misses in the window every open invitation is withdrawn and code
/// claims are refused until the window passes.
async fn take_invite(state: &AppState, claim: &PairClaim) -> ApiResult<PairingInvite> {
    match (claim.invite.as_deref(), claim.code.as_deref()) {
        (Some(invite), None) => state
            .pairings
            .write()
            .await
            .remove(invite)
            .ok_or((StatusCode::UNAUTHORIZED, "Pairing invitation is invalid or already used.".into())),
        (None, Some(code)) => {
            let now = now_secs();
            let mut failures = state.code_failures.lock().await;
            failures.retain(|at| now.saturating_sub(*at) < CODE_FAILURE_WINDOW_SECS);
            if failures.len() >= CODE_FAILURE_LIMIT {
                return Err((StatusCode::TOO_MANY_REQUESTS, "Too many wrong codes. Create a new invitation on the computer later.".into()));
            }
            let code = normalize_code(code);
            let mut pairings = state.pairings.write().await;
            let token = pairings.iter().find(|(_, invite)| code.len() == 8 && invite.code == code).map(|(token, _)| token.clone());
            if let Some(invite) = token.and_then(|token| pairings.remove(&token)) {
                return Ok(invite);
            }
            failures.push(now);
            if failures.len() >= CODE_FAILURE_LIMIT {
                pairings.clear();
                tracing::warn!("too many wrong pairing codes; withdrew all open invitations");
            }
            Err((StatusCode::UNAUTHORIZED, "That code is not valid or has already been used.".into()))
        }
        _ => Err((StatusCode::BAD_REQUEST, "Send either an invitation or a pairing code.".into())),
    }
}

async fn claim_pairing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(claim): Json<PairClaim>,
) -> ApiResult<Json<PairClaimResponse>> {
    let name = claim.device_name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err((StatusCode::BAD_REQUEST, "Device name must be 1-80 characters.".into()));
    }

    let invite = take_invite(&state, &claim).await?;
    if invite.expires_at < now_secs() {
        return Err((StatusCode::UNAUTHORIZED, "Pairing invitation expired.".into()));
    }

    let user_agent: String = headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .chars()
        .take(160)
        .collect();
    let device_id = Uuid::new_v4().to_string();
    let token = Uuid::new_v4().simple().to_string() + &Uuid::new_v4().simple().to_string();
    let timestamp = now_secs();
    state.devices.write().await.insert(
        device_id.clone(),
        StoredDevice {
            id: device_id.clone(),
            name: name.to_string(),
            token_hash: hash_token(&token),
            paired_at: timestamp,
            last_seen: timestamp,
            user_agent,
        },
    );
    persist(&state).await;
    broadcast(&state, serde_json::json!({ "type": "devices.update" }));
    Ok(Json(PairClaimResponse { device_id, token }))
}

async fn revoke_device(
    State(state): State<AppState>,
    Path(device_id): Path<String>,
) -> StatusCode {
    if state.devices.write().await.remove(&device_id).is_none() {
        return StatusCode::NOT_FOUND;
    }
    state.bridge.lock().await.revoke_device(&device_id);
    persist(&state).await;
    let _ = state.kick_tx.send(Kick { device_id, code: CLOSE_REVOKED, reason: "revoked" });
    broadcast(&state, serde_json::json!({ "type": "devices.update" }));
    StatusCode::NO_CONTENT
}

/// End the device's live connections without forgetting it. The device keeps its
/// credential and can reconnect when its user chooses to.
async fn disconnect_device(
    State(state): State<AppState>,
    Path(device_id): Path<String>,
) -> StatusCode {
    if !state.devices.read().await.contains_key(&device_id) {
        return StatusCode::NOT_FOUND;
    }
    let _ = state.kick_tx.send(Kick { device_id, code: CLOSE_DISCONNECTED, reason: "disconnected" });
    StatusCode::NO_CONTENT
}

async fn list_files(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
) -> Json<FilesResponse> {
    Json(FilesResponse { files: session_files(&state, &session_id).await })
}

async fn session_activity(State(state): State<AppState>, Path(session_id): Path<String>) -> ApiResult<Json<Value>> {
    if !state.sessions.read().await.contains_key(&session_id) {
        return Err((StatusCode::NOT_FOUND, "Session not found.".into()));
    }
    Ok(Json(state.activity.read().await.snapshot(&session_id)))
}

async fn session_activity_remote(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    authorize_device(&state, bearer_token(&headers)?).await?;
    require_remote_session(&state, &session_id).await?;
    Ok(Json(state.activity.read().await.snapshot(&session_id)))
}

async fn list_files_remote(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<FilesResponse>> {
    authorize_device(&state, bearer_token(&headers)?).await?;
    require_remote_session(&state, &session_id).await?;
    Ok(Json(FilesResponse { files: session_files(&state, &session_id).await }))
}

async fn upload_file(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    multipart: Multipart,
) -> ApiResult<Json<TempFile>> {
    let source = if query.get("source").is_some_and(|source| source == "agent") { "agent" } else { "user" };
    store_upload(&state, &session_id, multipart, source).await.map(Json)
}

async fn upload_file_remote(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    multipart: Multipart,
) -> ApiResult<Json<TempFile>> {
    authorize_device(&state, bearer_token(&headers)?).await?;
    require_remote_session(&state, &session_id).await?;
    store_upload(&state, &session_id, multipart, "user").await.map(Json)
}

/// Session ids come from URL paths and become directory names: allow only a safe alphabet.
fn valid_session_id(session_id: &str) -> bool {
    (1..=64).contains(&session_id.len())
        && session_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn check_session_id(session_id: &str) -> ApiResult<()> {
    if valid_session_id(session_id) { Ok(()) } else { Err((StatusCode::BAD_REQUEST, "Invalid session id.".into())) }
}

/// Last path component of a client file name, without separators or control characters.
fn safe_file_name(original: &str) -> String {
    let last = original.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = last.chars().filter(|c| !c.is_control()).take(120).collect();
    let trimmed = cleaned.trim().trim_start_matches('.');
    if trimmed.is_empty() { "upload.bin".to_string() } else { trimmed.to_string() }
}

/// MIME type an upload is judged by: guessed from the file name, falling back to the
/// declared Content-Type. With an allowlist, both the guess and any specific declared type
/// must be allowed, so a renamed file cannot slip through on either side.
fn upload_mime(settings: &Settings, name: &str, declared: Option<&str>) -> ApiResult<String> {
    let guessed = mime_guess::from_path(name).first().map(|mime| mime.essence_str().to_string());
    let declared = declared
        .map(|value| value.split(';').next().unwrap_or_default().trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && value != "application/octet-stream");
    let mime = guessed.clone().or(declared.clone()).unwrap_or_else(|| "application/octet-stream".into());
    let allowed = settings.allows_upload_type(&mime)
        && declared.as_deref().is_none_or(|value| settings.allows_upload_type(value));
    if !allowed {
        return Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, format!("Files of type {mime} are not allowed here.")));
    }
    Ok(mime)
}

async fn store_upload(state: &AppState, session_id: &str, mut multipart: Multipart, source: &str) -> ApiResult<TempFile> {
    require_interactive_session(state, session_id).await?;
    check_session_id(session_id)?;
    if !state.sessions.read().await.contains_key(session_id) {
        return Err((StatusCode::NOT_FOUND, "Session not found.".into()));
    }

    let settings = state.settings.read().await.clone();
    let max_bytes = (settings.max_upload_mb as usize) * 1024 * 1024;
    while let Some(mut field) = multipart.next_field().await.map_err(bad_upload)? {
        if field.name() != Some("file") {
            continue;
        }

        let safe_name = safe_file_name(field.file_name().unwrap_or("upload.bin"));
        let mime = upload_mime(&settings, &safe_name, field.content_type())?;

        let session_dir = state.temp_root.join(session_id);
        fs::create_dir_all(&session_dir).await.map_err(internal_error)?;
        set_private_dir_permissions(&session_dir).await;

        let id = Uuid::new_v4().to_string();
        let disk_path = session_dir.join(format!("{}-{}", id, safe_name));
        let mut output = fs::File::create(&disk_path).await.map_err(internal_error)?;
        let mut size: usize = 0;

        let written: ApiResult<()> = async {
            while let Some(chunk) = field.chunk().await.map_err(bad_upload)? {
                size += chunk.len();
                if size > max_bytes {
                    return Err((
                        StatusCode::PAYLOAD_TOO_LARGE,
                        format!("File is larger than the {} MiB limit.", max_bytes / 1024 / 1024),
                    ));
                }
                output.write_all(&chunk).await.map_err(internal_error)?;
            }
            output.flush().await.map_err(internal_error)
        }
        .await;
        drop(output);
        if let Err(error) = written {
            let _ = fs::remove_file(&disk_path).await;
            return Err(error);
        }

        let file = TempFile {
            source: source.to_string(),
            id,
            name: safe_name,
            path: disk_path.to_string_lossy().to_string(),
            size: size as u64,
            mime,
            created_at: now_secs(),
            origin: None,
        };
        state.files.write().await.entry(session_id.to_string()).or_default().push(file.clone());
        notify_session_files(state, session_id).await;
        return Ok(file);
    }

    Err((StatusCode::BAD_REQUEST, "Expected multipart field named file.".into()))
}

/// Multipart stream errors: the body limit surfaces here as well.
fn bad_upload(error: axum::extract::multipart::MultipartError) -> ApiError {
    let status = error.status();
    if status == StatusCode::PAYLOAD_TOO_LARGE {
        return (status, "File is larger than the upload limit.".into());
    }
    (status, error.body_text())
}

async fn download_file_local(
    State(state): State<AppState>,
    Path((session_id, file_id)): Path<(String, String)>,
) -> ApiResult<Response> {
    download_temp_file(&state, &session_id, &file_id).await
}

async fn download_file_remote(
    State(state): State<AppState>,
    Path((session_id, file_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    authorize_device(&state, bearer_token(&headers)?).await?;
    require_remote_session(&state, &session_id).await?;
    download_temp_file(&state, &session_id, &file_id).await
}

async fn download_temp_file(state: &AppState, session_id: &str, file_id: &str) -> ApiResult<Response> {
    check_session_id(session_id)?;
    let file = state.files.read().await.get(session_id)
        .and_then(|files| files.iter().find(|file| file.id == file_id)).cloned()
        .ok_or((StatusCode::NOT_FOUND, "Temporary file not found.".into()))?;
    // Canonicalize both sides to reject symlinks escaping the session sandbox.
    let root = fs::canonicalize(state.temp_root.join(session_id)).await
        .map_err(|_| (StatusCode::NOT_FOUND, "Temporary file not found.".into()))?;
    let path = fs::canonicalize(&file.path).await
        .map_err(|_| (StatusCode::NOT_FOUND, "Temporary file not found.".into()))?;
    if !path.starts_with(&root) {
        return Err((StatusCode::FORBIDDEN, "Refusing to download outside the session sandbox.".into()));
    }
    let bytes = fs::read(path).await.map_err(internal_error)?;
    let name = safe_file_name(&file.name);
    let encoded: String = name.bytes().map(|byte| format!("%{byte:02X}")).collect();
    let disposition = format!("attachment; filename=\"download\"; filename*=UTF-8''{encoded}");
    Ok(([
        (header::CONTENT_TYPE, "application/octet-stream".to_string()),
        (header::CONTENT_DISPOSITION, disposition),
        (header::CACHE_CONTROL, "no-store".to_string()),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
    ], bytes).into_response())
}

async fn delete_file_local(
    State(state): State<AppState>,
    Path((session_id, file_id)): Path<(String, String)>,
) -> ApiResult<StatusCode> {
    delete_temp_file(&state, &session_id, &file_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_file_remote(
    State(state): State<AppState>,
    Path((session_id, file_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> ApiResult<StatusCode> {
    authorize_device(&state, bearer_token(&headers)?).await?;
    require_remote_session(&state, &session_id).await?;
    delete_temp_file(&state, &session_id, &file_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_temp_file(state: &AppState, session_id: &str, file_id: &str) -> ApiResult<()> {
    check_session_id(session_id)?;
    require_interactive_session(state, session_id).await?;
    {
        // Keep the exact metadata registered until disk deletion succeeds. An
        // I/O error must leave a repeatable delete, not an orphaned disk file.
        let mut files = state.files.write().await;
        let session_files = files.get_mut(session_id)
            .ok_or((StatusCode::NOT_FOUND, "Temporary file not found.".into()))?;
        let index = session_files.iter().position(|f| f.id == file_id)
            .ok_or((StatusCode::NOT_FOUND, "Temporary file not found.".into()))?;
        let path = PathBuf::from(&session_files[index].path);
        if !path.starts_with(state.temp_root.join(session_id)) {
            return Err((StatusCode::FORBIDDEN, "Refusing to delete outside the session sandbox.".into()));
        }
        match fs::remove_file(&path).await {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(internal_error(error)),
        }
        session_files.remove(index);
    }

    notify_session_files(state, session_id).await;
    Ok(())
}

async fn session_files(state: &AppState, session_id: &str) -> Vec<TempFile> {
    state.files.read().await.get(session_id).cloned().unwrap_or_default()
}

async fn notify_session_files(state: &AppState, session_id: &str) {
    let files = session_files(state, session_id).await;
    if let Some(session) = state.sessions.read().await.get(session_id) {
        if let Some(command_tx) = &session.command_tx {
            let _ = command_tx.send(serde_json::json!({ "type": "temp.files", "files": files }));
        }
    }
    broadcast(state, serde_json::json!({
        "type": "files.update",
        "sessionId": session_id,
        "files": files
    }));
}

async fn browser_ws(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| browser_socket(socket, state, None))
}

async fn browser_ws_remote(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<impl IntoResponse> {
    let token = websocket_token(&headers)?;
    let device_id = authorize_device(&state, token).await?;
    Ok(ws
        .protocols(["pi-companion"])
        .on_upgrade(move |socket| browser_socket(socket, state, Some(device_id))))
}

/// Whether a broadcast event may be shown to a paired device.
async fn visible_to_device(state: &AppState, value: &Value) -> bool {
    let session_id = value
        .get("sessionId")
        .and_then(Value::as_str)
        .or_else(|| value.get("session").and_then(|s| s.get("id")).and_then(Value::as_str));
    let Some(session_id) = session_id else { return false };
    if value.get("type").and_then(Value::as_str) == Some("session.removed") {
        return value.get("remoteEnabled").and_then(Value::as_bool) == Some(true);
    }
    // Let devices learn that a session stopped being shared, so they can hide it.
    if value.get("type").and_then(Value::as_str) == Some("session.update")
        && value.get("patch").and_then(|p| p.get("remoteEnabled")).is_some()
    {
        return true;
    }
    state
        .sessions
        .read()
        .await
        .get(session_id)
        .and_then(|s| s.snapshot.get("remoteEnabled"))
        .and_then(Value::as_bool)
        == Some(true)
}

async fn set_device_connection(state: &AppState, device_id: &str, delta: isize) {
    {
        let mut connections = state.device_connections.write().await;
        let entry = connections.entry(device_id.to_string()).or_insert(0);
        *entry = (*entry as isize + delta).max(0) as usize;
        if *entry == 0 {
            connections.remove(device_id);
        }
    }
    if delta < 0 {
        if let Some(device) = state.devices.write().await.get_mut(device_id) {
            device.last_seen = now_secs();
        }
        persist(state).await;
    }
    broadcast(state, serde_json::json!({ "type": "devices.update" }));
}

async fn browser_socket(socket: WebSocket, state: AppState, device_id: Option<String>) {
    let (mut sender, mut receiver) = socket.split();
    let mut events = state.browser_tx.subscribe();
    let mut kicks = state.kick_tx.subscribe();
    let mut shutdown = state.shutdown_tx.subscribe();
    let (close_tx, mut close_rx) = mpsc::unbounded_channel::<(u16, &'static str)>();
    let (receipt_tx, mut receipt_rx) = mpsc::channel::<Value>(BROWSER_RECEIPT_CAPACITY);
    if let Some(id) = &device_id {
        set_device_connection(&state, id, 1).await;
    }

    let writer_state = state.clone();
    let remote = device_id.is_some();
    let owner = device_id.clone().unwrap_or_else(|| LOCAL_OWNER.into());
    let mut send_task = tokio::spawn(async move {
        // Subscribe before prompting the client to refresh: registrations during its
        // initial HTTP fetch must not disappear between the fetch and socket upgrade.
        if sender.send(Message::Text(serde_json::json!({ "type": "resync" }).to_string().into())).await.is_err() { return; }
        let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
        loop {
            tokio::select! {
                _ = heartbeat.tick() => {
                    // Browsers automatically pong at the protocol level. The text frame
                    // also lets the UI detect a silent/half-open socket in JavaScript.
                    if sender.send(Message::Ping(Vec::new().into())).await.is_err() { break; }
                    if sender.send(Message::Text(serde_json::json!({ "type": "ping" }).to_string().into())).await.is_err() { break; }
                }
                close = close_rx.recv() => {
                    if let Some((code, reason)) = close {
                        let frame = CloseFrame { code, reason: reason.into() };
                        let _ = sender.send(Message::Close(Some(frame))).await;
                    }
                    break;
                }
                receipt = receipt_rx.recv() => {
                    let Some(receipt) = receipt else { break };
                    if sender.send(Message::Text(receipt.to_string().into())).await.is_err() { break; }
                }
                event = events.recv() => match event {
                    Ok(mut value) => {
                        if remote && !visible_to_device(&writer_state, &value).await { continue; }
                        submission_ids::localize(&owner, &mut value);
                        if sender.send(Message::Text(value.to_string().into())).await.is_err() { break; }
                    }
                    // A slow tab missed some events; tell it to re-fetch state so nothing it
                    // missed (a question, a status change) waits for the next reconnect.
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let resync = serde_json::json!({ "type": "resync" }).to_string();
                        if sender.send(Message::Text(resync.into())).await.is_err() { break; }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            }
        }
    });

    let mut kicked = false;
    let mut last_received = tokio::time::Instant::now();
    let mut liveness = tokio::time::interval(Duration::from_secs(15));
    loop {
        tokio::select! {
            _ = shutdown.recv() => {
                let _ = close_tx.send((1012, "Daemon restarting"));
                kicked = true;
                break;
            }
            _ = &mut send_task => break,
            _ = liveness.tick() => {
                if last_received.elapsed() >= Duration::from_secs(45) { break; }
            }
            message = receiver.next() => match message {
                Some(Ok(Message::Text(text))) => {
                    last_received = tokio::time::Instant::now();
                    let owner = device_id.as_deref().unwrap_or(LOCAL_OWNER);
                    if let Some(receipt) = forward_device_command(&state, &text, remote, owner, &receipt_tx).await {
                        // Do not turn one slow tab into an unbounded queue or
                        // silently drop a receipt on an otherwise live socket.
                        if receipt_tx.try_send(receipt).is_err() { break; }
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => { last_received = tokio::time::Instant::now(); }
            },
            kick = kicks.recv(), if remote => match kick {
                Ok(kick) if Some(&kick.device_id) == device_id.as_ref() => {
                    let _ = close_tx.send((kick.code, kick.reason));
                    kicked = true;
                    break;
                }
                Err(broadcast::error::RecvError::Closed) => break,
                _ => continue,
            },
        }
    }

    if kicked {
        let _ = tokio::time::timeout(Duration::from_secs(1), &mut send_task).await;
    }
    send_task.abort();
    if let Some(id) = &device_id {
        set_device_connection(&state, id, -1).await;
    }
}

const LOCAL_OWNER: &str = "local";

#[cfg(test)]
async fn forward_browser_command(state: &AppState, text: &str, remote: bool) -> Option<Value> {
    let (reply, _replies) = mpsc::channel(1);
    forward_device_command(state, text, remote, LOCAL_OWNER, &reply).await
}

fn now_millis() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

async fn forward_device_command(state: &AppState, text: &str, remote: bool, owner: &str, reply: &mpsc::Sender<Value>) -> Option<Value> {
    let envelope = serde_json::from_str::<BrowserEnvelope>(text).ok()?;
    if envelope.request_id.as_ref().is_some_and(|id| {
        id.is_empty() || id.len() > 128
            || !id.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.:".contains(&c))
            || !valid_session_id(&envelope.session_id)
    }) {
        return None; // malformed correlation IDs are never echoed or forwarded
    }
    let receipt = |queued: bool| {
        envelope.request_id.as_ref().map(|request_id| {
            let mut receipt = serde_json::json!({
                "type": "command.receipt", "sessionId": envelope.session_id, "requestId": request_id,
                "status": if queued { "queued" } else { "rejected" },
            });
            if !queued {
                // Same answer for foreign, absent, closed or read-only sessions.
                // In particular, never echo the prompt or draft being rejected.
                receipt["message"] = Value::String("Session is unavailable for this command.".into());
            }
            receipt
        })
    };
    let sessions = state.sessions.read().await;
    let Some(session) = sessions.get(&envelope.session_id) else { return receipt(false) };
    if remote && session.snapshot.get("remoteEnabled").and_then(Value::as_bool) != Some(true) {
        return receipt(false);
    }
    if session.snapshot.get("readOnly").and_then(Value::as_bool) == Some(true)
        && !matches!(envelope.command.get("type").and_then(Value::as_str), Some("ask_answer" | "ask_cancel")) {
        return receipt(false);
    }
    if envelope.request_id.is_some()
        && matches!(session.snapshot.get("status").and_then(Value::as_str), Some("stopped" | "disconnected" | "reconnecting")) {
        return receipt(false);
    }
    let command_type = envelope.command.get("type").and_then(Value::as_str);
    let delivery_id = envelope.request_id.as_deref().filter(|_| matches!(command_type, Some("prompt" | "steer")));
    if let Some(request_id) = delivery_id {
        match state.receipts.lock().await.admit(owner, &envelope.session_id, request_id, now_millis()) {
            receipts::Admission::New => {}
            receipts::Admission::Known(known) => {
                let mut replay = receipt(true)?;
                replay["delivery"] = known;
                return Some(replay);
            }
            receipts::Admission::Busy => {
                let mut busy = receipt(false)?;
                busy["message"] = Value::String("Too many messages are waiting for this session.".into());
                return Some(busy);
            }
        }
    }
    let Some(command_tx) = &session.command_tx else {
        forget_delivery(state, owner, &envelope.session_id, delivery_id).await;
        return receipt(false);
    };
    let mut command = serde_json::json!({ "type": "command", "command": envelope.command.clone() });
    if command_type == Some("git_diff") {
        state.diff_routes.lock().await.open(&envelope.session_id, &mut command["command"], reply, remote);
    }
    if let Some(ref request_id) = envelope.request_id {
        command["requestId"] = Value::String(request_id.clone());
    }
    if let Some(request_id) = delivery_id {
        command["requestId"] = Value::String(submission_ids::internal(owner, request_id));
    }
    if command_tx.send(command).is_err() {
        forget_delivery(state, owner, &envelope.session_id, delivery_id).await;
        return receipt(false);
    }
    // Keep the user activity ordered with the routed command. The receipt only
    // describes a daemon queue handoff, never Pi acceptance or execution. A bridge that
    // reports submissions adds the message once Pi has actually taken it.
    let shown_when_observed = delivery_id.is_some() && session.snapshot.get("submissions").is_some();
    if let Some(entry) = activity::user_message(&envelope.command).filter(|_| !shown_when_observed) {
        let mut log = state.activity.write().await;
        let message = log.record(&envelope.session_id, entry);
        broadcast(state, serde_json::json!({ "type": "bridge.event", "sessionId": envelope.session_id, "message": message }));
    }
    receipt(true)
}

async fn forget_delivery(state: &AppState, owner: &str, session_id: &str, delivery_id: Option<&str>) {
    if let Some(request_id) = delivery_id {
        state.receipts.lock().await.forget(owner, session_id, request_id);
    }
}

/// Mirror what the bridge knows about its submissions and add newly observed ones to the feed.
async fn record_submissions(state: &AppState, session_id: &str, submissions: Option<&Value>) {
    let Some(submissions) = submissions.and_then(Value::as_array) else { return };
    for submission in submissions {
        let field = |name: &str| submission.get(name).and_then(Value::as_str);
        let (Some(id), Some(status)) = (field("id"), field("status")) else { continue };
        let observed = state.receipts.lock().await.report(session_id, id, status, field("message"), now_millis());
        if !observed { continue; }
        let kind = if field("deliverAs") == Some("steer") { "steer" } else { "prompt" };
        let command = serde_json::json!({ "type": kind, "text": field("text").unwrap_or_default() });
        let Some(mut entry) = activity::user_message(&command) else { continue };
        entry["payload"]["requestId"] = Value::from(submission_ids::external(id));
        let mut log = state.activity.write().await;
        let message = log.record(session_id, entry);
        broadcast(state, serde_json::json!({ "type": "bridge.event", "sessionId": session_id, "message": message }));
    }
}

/// A diff answers one request, so it goes to that connection only. Unrequested ones are dropped.
async fn reply_with_diff(state: &AppState, session_id: &str, mut diff: Value) {
    let shared = state.sessions.read().await.get(session_id)
        .is_some_and(|session| session.snapshot.get("remoteEnabled").and_then(Value::as_bool) == Some(true));
    let Some(reply) = state.diff_routes.lock().await.take(session_id, &mut diff, shared) else { return };
    let _ = reply.try_send(serde_json::json!({ "type": "bridge.event", "sessionId": session_id, "message": diff }));
}

async fn record_command_result(state: &AppState, session_id: &str, message: &Value) {
    if message.get("event").and_then(Value::as_str) != Some("command.result") { return; }
    let field = |name: &str| message.pointer(&format!("/payload/{name}")).and_then(Value::as_str);
    let (Some(id), Some(status)) = (field("requestId"), field("status")) else { return };
    state.receipts.lock().await.report_result(session_id, id, status, field("message"), now_millis());
}

async fn session_submissions(Path(session_id): Path<String>, State(state): State<AppState>) -> ApiResult<Json<Vec<Value>>> {
    check_session_id(&session_id)?;
    Ok(Json(state.receipts.lock().await.list(LOCAL_OWNER, &session_id, now_millis())))
}

async fn session_submissions_remote(
    Path(session_id): Path<String>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<Vec<Value>>> {
    check_session_id(&session_id)?;
    let device_id = authorize_device(&state, bearer_token(&headers)?).await?;
    require_remote_session(&state, &session_id).await?;
    Ok(Json(state.receipts.lock().await.list(&device_id, &session_id, now_millis())))
}

async fn bridge_ws(
    ws: WebSocketUpgrade,
    Path(session_id): Path<String>,
    State(state): State<AppState>,
) -> ApiResult<impl IntoResponse> {
    check_session_id(&session_id)?;
    Ok(ws.on_upgrade(move |socket| bridge_socket(socket, session_id, state)))
}

async fn bridge_socket(socket: WebSocket, session_id: String, state: AppState) {
    let (mut sender, mut receiver) = socket.split();
    let (command_tx, mut command_rx) = mpsc::unbounded_channel::<Value>();
    let mut shutdown = state.shutdown_tx.subscribe();
    let mut send_task = tokio::spawn(async move {
        let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
        loop {
            tokio::select! {
                _ = heartbeat.tick() => {
                    if sender.send(Message::Ping(Vec::new().into())).await.is_err() { break; }
                }
                command = command_rx.recv() => {
                    let Some(command) = command else { break };
                    if sender.send(Message::Text(command.to_string().into())).await.is_err() { break; }
                }
            }
        }
    });

    let mut registered = false;
    let mut last_received = tokio::time::Instant::now();
    let mut liveness = tokio::time::interval(Duration::from_secs(15));
    loop {
        let message = tokio::select! {
            _ = shutdown.recv() => break,
            _ = &mut send_task => break,
            _ = liveness.tick() => {
                if last_received.elapsed() >= Duration::from_secs(45) { break; }
                continue;
            }
            message = receiver.next() => message,
        };
        let text = match message {
            Some(Ok(Message::Text(text))) => text,
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
            Some(Ok(_)) => { last_received = tokio::time::Instant::now(); continue; }
        };
        last_received = tokio::time::Instant::now();
        let Ok(value) = serde_json::from_str::<Value>(&text) else { continue };
        // An old socket can finish closing after a replacement already registered:
        // once retired it may never act for the session again, so drop it.
        if value.get("type").and_then(Value::as_str) != Some("register") {
            let sessions = state.sessions.read().await;
            let owns_session = sessions.get(&session_id).and_then(|s| s.command_tx.as_ref())
                .is_some_and(|tx| tx.same_channel(&command_tx));
            if !owns_session { break; }
        }
        match value.get("type").and_then(Value::as_str) {
            Some("register") => {
                // Pi registers once per socket. A retired socket cannot
                // reclaim ownership by issuing a second registration.
                if registered { continue; }
                let Some(snapshot) = value.get("session").filter(|s| {
                    s.get("id").and_then(Value::as_str) == Some(session_id.as_str())
                }).cloned() else { break };
                registered = true;
                let snapshot_submissions = snapshot.get("submissions").cloned();
                {
                    let mut sessions = state.sessions.write().await;
                    let previous = sessions.insert(session_id.clone(), Session { snapshot: snapshot.clone(), command_tx: Some(command_tx.clone()) });
                    // The old socket's close will be ignored, so settle its waiting messages here.
                    if previous.is_some_and(|session| session.command_tx.is_some()) {
                        state.receipts.lock().await.disconnected(&session_id, now_millis());
                    }
                    state.reconnect_epochs.lock().await.remove(&session_id);
                    broadcast(&state, serde_json::json!({ "type": "session.register", "session": snapshot }));
                }
                record_submissions(&state, &session_id, snapshot_submissions.as_ref()).await;
                cache_session_usage(&state, &session_id).await;
                notify_session_files(&state, &session_id).await;
            }
            Some("session.update") => {
                // Validate ownership under the same lock as mutation/publication:
                // a retired socket must never stop or hide its replacement.
                let mut sessions = state.sessions.write().await;
                let Some(session) = sessions.get_mut(&session_id) else { break };
                if !session.command_tx.as_ref().is_some_and(|tx| tx.same_channel(&command_tx)) { break; }
                if let (Some(patch), Some(snapshot)) = (value.get("session").and_then(Value::as_object), session.snapshot.as_object_mut()) {
                    for (key, value) in patch {
                        snapshot.insert(key.clone(), value.clone());
                    }
                    if patch.get("remoteEnabled").and_then(Value::as_bool) == Some(false) {
                        // Resharing later must not revive device links issued while it was shared.
                        state.bridge.lock().await.revoke_session_devices(&session_id);
                    }
                    broadcast(&state, serde_json::json!({
                        "type": "session.update",
                        "sessionId": session_id,
                        "patch": patch
                    }));
                }
                drop(sessions);
                record_submissions(&state, &session_id, value.pointer("/session/submissions")).await;
                cache_session_usage(&state, &session_id).await;
            }
            Some("file.delete") => {
                let request_id = value.get("requestId").and_then(Value::as_str).unwrap_or_default().to_string();
                let file_id = value.get("fileId").and_then(Value::as_str).unwrap_or_default().to_string();
                let result = delete_temp_file(&state, &session_id, &file_id).await;
                let (ok, error) = match result {
                    Ok(_) => (true, None),
                    Err((_, message)) => (false, Some(message)),
                };
                let _ = command_tx.send(serde_json::json!({
                    "type": "file.delete.result",
                    "requestId": request_id,
                    "ok": ok,
                    "error": error
                }));
            }
            Some("git.diff") => reply_with_diff(&state, &session_id, value).await,
            other => {
                let value = if other == Some("tool.images") {
                    let Some(stored) = bridge::store_tool_images(&state, &session_id, &value).await else { continue };
                    stored
                } else { value };
                record_command_result(&state, &session_id, &value).await;
                // Hold the log lock while publishing so seq order matches broadcast order.
                let mut log = state.activity.write().await;
                let message = if activity::is_activity(&value)
                    && !matches!(value.get("event").and_then(Value::as_str), Some("command.result" | "quota.refresh.result")) {
                    log.record(&session_id, value)
                } else { value };
                broadcast(&state, serde_json::json!({
                    "type": "bridge.event",
                    "sessionId": session_id,
                    "message": message
                }));
            }
        }
    }

    send_task.abort();
    if let Some(epoch) = mark_bridge_disconnected(&state, &session_id, &command_tx).await {
        cache_session_usage(&state, &session_id).await;
        tokio::spawn(async move {
            tokio::time::sleep(BRIDGE_RECONNECT_GRACE).await;
            finish_bridge_disconnect(&state, &session_id, &epoch).await;
        });
    }
}

async fn mark_bridge_disconnected(
    state: &AppState,
    session_id: &str,
    ownership: &mpsc::UnboundedSender<Value>,
) -> Option<Arc<()>> {
    let mut sessions = state.sessions.write().await;
    let session = sessions.get_mut(session_id)?;
    if !session.command_tx.as_ref().is_some_and(|tx| tx.same_channel(ownership)) {
        return None;
    }
    let epoch = Arc::new(());
    session.command_tx = None;
    state.reconnect_epochs.lock().await.insert(session_id.to_string(), epoch.clone());
    state.receipts.lock().await.disconnected(session_id, now_millis());

    // A deliberate stop reported before closing is different from a socket
    // loss, and remains stopped. A connection loss alone proves neither.
    let stopped = session.snapshot.get("status").and_then(Value::as_str) == Some("stopped");
    let patch = if stopped {
        let at = now_secs();
        session.snapshot["disconnectedAt"] = Value::from(at);
        serde_json::json!({ "status": "stopped", "disconnectedAt": at })
    } else {
        session.snapshot["status"] = Value::String("reconnecting".into());
        serde_json::json!({ "status": "reconnecting" })
    };
    // Bridge links die with the socket, even while the session can reconnect.
    state.bridge.lock().await.revoke_session(session_id);
    broadcast(state, serde_json::json!({
        "type": "session.update", "sessionId": session_id, "patch": patch,
    }));
    Some(epoch)
}

async fn finish_bridge_disconnect(state: &AppState, session_id: &str, epoch: &Arc<()>) {
    let mut sessions = state.sessions.write().await;
    let Some(session) = sessions.get_mut(session_id) else { return };
    {
        let mut epochs = state.reconnect_epochs.lock().await;
        if session.command_tx.is_some() || !epochs.get(session_id).is_some_and(|current| Arc::ptr_eq(current, epoch)) {
            return;
        }
        epochs.remove(session_id);
    }
    if session.snapshot.get("status").and_then(Value::as_str) != Some("stopped") {
        let at = now_secs();
        session.snapshot["status"] = Value::String("stopped".into());
        session.snapshot["disconnectedAt"] = Value::from(at);
        broadcast(state, serde_json::json!({
            "type": "session.update", "sessionId": session_id,
            "patch": { "status": "stopped", "disconnectedAt": at },
        }));
    }

    // Detach only this epoch's directory while the session and file maps
    // are fenced. Delete the detached path after unlocking so a replacement
    // can register and create a fresh directory without its files being hit.
    let mut files = state.files.write().await;
    let dir = state.temp_root.join(session_id);
    let retired = state.temp_root.join(format!(".retired-{}", Uuid::new_v4()));
    let renamed = match fs::rename(&dir, &retired).await {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => return, // preserve the file map for a later explicit retry
    };
    if files.remove(session_id).is_some_and(|previous| !previous.is_empty()) {
        broadcast(state, serde_json::json!({
            "type": "files.update", "sessionId": session_id, "files": [],
        }));
    }
    drop(files);
    drop(sessions);
    if renamed {
        let _ = fs::remove_dir_all(retired).await;
    }
}

async fn require_remote_session(state: &AppState, session_id: &str) -> ApiResult<()> {
    let sessions = state.sessions.read().await;
    match sessions.get(session_id) {
        Some(session) if session.snapshot.get("remoteEnabled").and_then(Value::as_bool) == Some(true) => Ok(()),
        Some(_) => Err((StatusCode::FORBIDDEN, "Remote control is disabled for this session.".into())),
        None => Err((StatusCode::NOT_FOUND, "Session not found.".into())),
    }
}

async fn authorize_device(state: &AppState, token: &str) -> ApiResult<String> {
    let hash = hash_token(token);
    let mut devices = state.devices.write().await;
    if let Some(device) = devices.values_mut().find(|d| d.token_hash == hash) {
        device.last_seen = now_secs();
        return Ok(device.id.clone());
    }
    Err((StatusCode::UNAUTHORIZED, "Invalid device token.".into()))
}

fn bearer_token(headers: &HeaderMap) -> ApiResult<&str> {
    let value = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .ok_or((StatusCode::UNAUTHORIZED, "Missing device credential.".into()))?;
    value
        .strip_prefix("Bearer ")
        .filter(|token| !token.is_empty())
        .ok_or((StatusCode::UNAUTHORIZED, "Invalid authorization header.".into()))
}

fn websocket_token(headers: &HeaderMap) -> ApiResult<&str> {
    let protocols = headers
        .get("sec-websocket-protocol")
        .and_then(|value| value.to_str().ok())
        .ok_or((StatusCode::UNAUTHORIZED, "Missing WebSocket credential.".into()))?;
    protocols
        .split(',')
        .map(str::trim)
        .find_map(|value| value.strip_prefix("token."))
        .filter(|token| !token.is_empty())
        .ok_or((StatusCode::UNAUTHORIZED, "Missing WebSocket device credential.".into()))
}

fn hash_token(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

fn broadcast(state: &AppState, value: Value) {
    let _ = state.browser_tx.send(value);
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

fn internal_error(error: impl std::fmt::Display) -> ApiError {
    tracing::warn!("request failed: {error}");
    (StatusCode::INTERNAL_SERVER_ERROR, "Internal server error.".into())
}

#[cfg(unix)]
async fn set_private_dir_permissions(path: &FsPath) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(metadata) = fs::metadata(path).await {
        let mut permissions = metadata.permissions();
        permissions.set_mode(0o700);
        let _ = fs::set_permissions(path, permissions).await;
    }
}

#[cfg(not(unix))]
async fn set_private_dir_permissions(_path: &FsPath) {}
