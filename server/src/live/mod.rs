//! Live view: a real browser on the computer running Pi shows a localhost page, and the device sees
//! its picture and controls it, like computer use.
//!
//! The endpoint proxy (see bridge.rs) loads a page inside the device's own browser. It has to rewrite
//! URLs and strip cookies, so pages that rely on sign-in, storage, workers or absolute addresses can
//! break. Here the page runs unchanged where its server is. Only pictures leave the computer, and only
//! taps, scrolls and keys enter it.
//!
//! A live view hangs on the same bridge link as the proxy: the agent must have mentioned the server,
//! the person confirms, and the view ends when the link is revoked, its lease lapses or the device
//! goes away. The browser has an empty throwaway profile, and `guard` limits what it can connect to.

mod guard;
mod input;
mod launch;

use std::{collections::VecDeque, sync::Arc, time::Duration};

use axum::{
    extract::{Path, State, WebSocketUpgrade, ws::{Message, WebSocket}},
    http::{HeaderMap, StatusCode},
    response::Response,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite};

use crate::{ApiResult, AppState, activity::MentionKind};
use super::{Caller, Endpoint, authorize_endpoint, companion_ports, socket::Cancellation};
use input::{PointerKind, Request, Travel, Viewport};

pub use launch::{find_browser, profiles_deleted};

/// Each view is a browser of its own, so only a few run at once.
pub const MAX_LIVE_VIEWS: usize = 3;
const MAX_REQUEST_BYTES: usize = 64 * 1024;
const START_WAIT: Duration = Duration::from_secs(15);
const CALL_TIMEOUT: Duration = Duration::from_secs(15);
const HEARTBEAT: Duration = Duration::from_secs(15);
const SILENCE_LIMIT: Duration = Duration::from_secs(45);
const MAX_OPTIONS: usize = 200;

pub async fn live_local(ws: WebSocketUpgrade, State(state): State<AppState>, Path(token): Path<String>) -> ApiResult<Response> {
    open(ws, state, &token, Caller::Admin).await
}

pub async fn live_remote(ws: WebSocketUpgrade, State(state): State<AppState>, Path(token): Path<String>, headers: HeaderMap) -> ApiResult<Response> {
    let device = crate::authorize_device(&state, crate::websocket_token(&headers)?).await?;
    open(ws, state, &token, Caller::Device(device)).await
}

async fn open(ws: WebSocketUpgrade, state: AppState, token: &str, caller: Caller) -> ApiResult<Response> {
    let endpoint = authorize_endpoint(&state, matches!(caller, Caller::Device(_)), token).await?;
    // The proxy trusts the link alone. A view can also type, so its owner must open it.
    if endpoint.caller != caller {
        return Err((StatusCode::NOT_FOUND, "This bridge link has expired. Open it again from the session.".into()));
    }
    Ok(ws.protocols(["pi-companion"]).max_message_size(MAX_REQUEST_BYTES).on_upgrade(move |socket| view(socket, state, endpoint)))
}

async fn tell(socket: &mut WebSocket, message: Value) -> bool {
    socket.send(Message::Text(message.to_string().into())).await.is_ok()
}

async fn view(mut socket: WebSocket, state: AppState, endpoint: Endpoint) {
    let mut cancellation = Cancellation::watch(&state, &endpoint);
    let outcome = {
        let permit = state.live_view_permits.clone().try_acquire_owned();
        let running = async {
            let _permit = permit.map_err(|_| "Other live views are already open. Close one and try again.".to_string())?;
            run(&mut socket, &state, &endpoint).await
        };
        tokio::select! {
            biased;
            _ = cancellation.happened() => Err("This link ended, for example because Pi stopped or sharing was turned off.".to_string()),
            outcome = running => outcome,
        }
    };
    if let Err(message) = outcome {
        tell(&mut socket, json!({ "type": "ended", "message": message })).await;
    }
    let _ = socket.close().await;
}

async fn next_request(socket: &mut WebSocket) -> Option<Request> {
    loop {
        match socket.recv().await? {
            Ok(Message::Text(text)) => {
                if let Ok(request) = serde_json::from_str(&text) {
                    return Some(request);
                }
            }
            Ok(Message::Close(_)) | Err(_) => return None,
            Ok(_) => {}
        }
    }
}

/// The address to open. A server bound to every interface is reached on this computer.
fn browsable_origin(endpoint: &Endpoint) -> String {
    let unspecified = endpoint.host_header.starts_with("0.0.0.0") || endpoint.host_header.starts_with("[::]");
    if unspecified { format!("http://{}", endpoint.connect_authority) } else { endpoint.origin.clone() }
}

/// Whether the agent wrote the address of a server on this local port, in any of its spellings.
fn mentioned_servers(state: &AppState, session_id: &str) -> guard::Mentioned {
    let (activity, session_id) = (state.activity.clone(), session_id.to_string());
    Arc::new(move |port| {
        let (activity, session_id) = (activity.clone(), session_id.clone());
        Box::pin(async move {
            let activity = activity.read().await;
            ["http", "https"].iter().any(|scheme| ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].iter().any(|host| {
                activity.mentions(&session_id, &format!("{scheme}://{host}:{port}"), MentionKind::Origin)
            }))
        })
    })
}

async fn run(socket: &mut WebSocket, state: &AppState, endpoint: &Endpoint) -> Result<(), String> {
    let first = tokio::time::timeout(START_WAIT, next_request(socket)).await.ok().flatten();
    let Some(Request::Start { path, viewport }) = first else { return Ok(()) };
    let origin = browsable_origin(endpoint);
    let url = input::page_url(&origin, &path).ok_or("That address cannot be opened.")?;
    let program = find_browser().ok_or("No Chrome, Chromium, Edge or Brave was found on the computer running Pi.")?;
    let mut guard = guard::Guard::start(companion_ports(), endpoint.port, mentioned_servers(state, &endpoint.session_id)).await.map_err(|error| format!("The live view could not start. {error}"))?;
    let browser = launch::Browser::launch(&program, guard.port).await?;
    if let Some(port) = browser.devtools_port() {
        guard.refuse_devtools(port);
    }
    let outcome = async {
        let mut page = Page::attach(&browser.devtools_url, origin, viewport.bounded()).await?;
        page.start(&url).await?;
        page.serve(socket).await
    }.await;
    browser.close().await;
    outcome
}

type DevTools = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// What an answer from the browser is for, when it is not awaited in place.
#[derive(Clone, Copy, PartialEq)]
enum Awaited {
    History,
    Focus,
    /// A click or key that may have moved the focus.
    Acted,
}

struct Page {
    devtools: DevTools,
    next_id: u64,
    session: String,
    target: String,
    main_frame: String,
    origin: String,
    viewport: Viewport,
    awaited: Vec<(u64, Awaited)>,
    /// Events that arrived while a call was awaited in place.
    early: VecDeque<Value>,
    /// Pictures sent to the device and not drawn yet. The browser waits for them, so a slow
    /// connection skips pictures instead of falling behind.
    undrawn: VecDeque<Value>,
    history: Value,
    held: Option<bool>,
}

fn lost(_: impl std::fmt::Display) -> String {
    "The browser on the computer running Pi closed unexpectedly. Open the page again.".to_string()
}

/// The focused field, so the device can offer its keyboard, or a list for a drop-down: headless
/// browsers do not draw those.
const FOCUS_SCRIPT: &str = r#"(() => {
  let e = document.activeElement;
  while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement;
  if (!e || e === document.body) return { editable: false };
  if (e instanceof HTMLSelectElement && !e.multiple && !e.disabled) {
    return { editable: false, options: [...e.options].slice(0, 200).map(o => ({ label: o.label.slice(0, 200), disabled: o.disabled })), selected: e.selectedIndex };
  }
  const typed = e instanceof HTMLInputElement && !/^(button|checkbox|radio|submit|reset|file|range|color|image)$/.test(e.type);
  return { editable: typed || e instanceof HTMLTextAreaElement || e.isContentEditable };
})()"#;

fn choose_script(index: u32) -> String {
    format!(r#"(() => {{
  let e = document.activeElement;
  while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement;
  if (!(e instanceof HTMLSelectElement) || !e.options[{index}] || e.options[{index}].disabled) return;
  e.selectedIndex = {index};
  e.dispatchEvent(new Event('input', {{ bubbles: true }}));
  e.dispatchEvent(new Event('change', {{ bubbles: true }}));
}})()"#)
}

fn is_web_page(url: &str) -> bool {
    url.starts_with("http://") || url.starts_with("https://")
}

impl Page {
    async fn attach(devtools_url: &str, origin: String, viewport: Viewport) -> Result<Self, String> {
        let connected = tokio::time::timeout(CALL_TIMEOUT, tokio_tungstenite::connect_async(devtools_url)).await;
        let (devtools, _) = connected.map_err(lost)?.map_err(lost)?;
        let mut page = Self {
            devtools, origin, viewport,
            next_id: 0, session: String::new(), target: String::new(), main_frame: String::new(),
            awaited: Vec::new(), early: VecDeque::new(), undrawn: VecDeque::new(), history: Value::Null, held: None,
        };
        let targets = page.call("Target.getTargets", json!({})).await?;
        let existing = targets["targetInfos"].as_array().and_then(|targets| targets.iter().find(|target| target["type"] == "page"));
        page.target = match existing.and_then(|target| target["targetId"].as_str()) {
            Some(id) => id.to_string(),
            None => page.call("Target.createTarget", json!({ "url": "about:blank" })).await?["targetId"].as_str().ok_or("The browser opened no page.")?.to_string(),
        };
        let attached = page.call("Target.attachToTarget", json!({ "targetId": page.target, "flatten": true })).await?;
        page.session = attached["sessionId"].as_str().ok_or("The browser page could not be controlled.")?.to_string();
        // Downloads would land on the computer running Pi, where nobody asked for them.
        page.browser_call("Browser.setDownloadBehavior", json!({ "behavior": "deny" })).await?;
        page.browser_call("Target.setDiscoverTargets", json!({ "discover": true })).await?;
        Ok(page)
    }

    async fn start(&mut self, url: &str) -> Result<(), String> {
        self.call("Page.enable", json!({})).await?;
        self.call("Inspector.enable", json!({})).await?;
        self.call("Page.setInterceptFileChooserDialog", json!({ "enabled": true })).await?;
        let tree = self.call("Page.getFrameTree", json!({})).await?;
        self.main_frame = tree["frameTree"]["frame"]["id"].as_str().unwrap_or_default().to_string();
        self.call("Emulation.setDeviceMetricsOverride", input::metrics(self.viewport)).await?;
        // A headless page has no window to focus, and unfocused pages hide carets and pause.
        self.call("Emulation.setFocusEmulationEnabled", json!({ "enabled": true })).await?;
        self.call("Page.startScreencast", input::screencast(self.viewport)).await?;
        self.send("Page.navigate", json!({ "url": url })).await?;
        Ok(())
    }

    async fn write(&mut self, method: &str, params: Value, session: Option<String>) -> Result<u64, String> {
        self.next_id += 1;
        let mut message = json!({ "id": self.next_id, "method": method, "params": params });
        if let Some(session) = session {
            message["sessionId"] = json!(session);
        }
        self.devtools.send(tungstenite::Message::Text(message.to_string().into())).await.map_err(lost)?;
        Ok(self.next_id)
    }

    /// Send a page command without waiting for its answer.
    async fn send(&mut self, method: &str, params: Value) -> Result<u64, String> {
        let session = Some(self.session.clone());
        self.write(method, params, session).await
    }

    async fn ask(&mut self, method: &str, params: Value, awaited: Awaited) -> Result<(), String> {
        let id = self.send(method, params).await?;
        self.awaited.push((id, awaited));
        Ok(())
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let session = Some(self.session.clone()).filter(|session| !session.is_empty());
        let id = self.write(method, params, session).await?;
        self.answer_to(id, method).await
    }

    async fn browser_call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.write(method, params, None).await?;
        self.answer_to(id, method).await
    }

    async fn answer_to(&mut self, id: u64, method: &str) -> Result<Value, String> {
        let answer = tokio::time::timeout(CALL_TIMEOUT, async {
            loop {
                let mut message = Self::read(&mut self.devtools).await?;
                if message["id"].as_u64() == Some(id) {
                    if let Some(error) = message["error"]["message"].as_str() {
                        tracing::debug!("live view: {method} failed: {error}");
                        return Err("The browser on the computer running Pi is too old for a live view.".to_string());
                    }
                    return Ok(message["result"].take());
                }
                self.early.push_back(message);
            }
        });
        answer.await.map_err(lost)?
    }

    async fn read(devtools: &mut DevTools) -> Result<Value, String> {
        loop {
            match devtools.next().await {
                Some(Ok(tungstenite::Message::Text(text))) => return serde_json::from_str(&text).map_err(lost),
                Some(Ok(tungstenite::Message::Close(_))) | None => return Err(lost("closed")),
                Some(Ok(_)) => {}
                Some(Err(error)) => return Err(lost(error)),
            }
        }
    }

    async fn serve(&mut self, socket: &mut WebSocket) -> Result<(), String> {
        let mut heartbeat = tokio::time::interval(HEARTBEAT);
        let mut last_heard = tokio::time::Instant::now();
        while let Some(event) = self.early.pop_front() {
            self.handle_event(socket, event).await?;
        }
        loop {
            tokio::select! {
                message = socket.recv() => {
                    last_heard = tokio::time::Instant::now();
                    match message {
                        Some(Ok(Message::Text(text))) => {
                            if let Ok(request) = serde_json::from_str(&text) {
                                self.handle_request(request).await?;
                            }
                        }
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Ok(()),
                        Some(Ok(_)) => {}
                    }
                }
                event = Self::read(&mut self.devtools) => self.handle_event(socket, event?).await?,
                _ = heartbeat.tick() => {
                    if last_heard.elapsed() > SILENCE_LIMIT || socket.send(Message::Ping(Vec::new().into())).await.is_err() {
                        return Ok(());
                    }
                }
            }
        }
    }

    async fn handle_request(&mut self, request: Request) -> Result<(), String> {
        match &request {
            Request::Start { .. } => {}
            Request::Ack => {
                if let Some(frame) = self.undrawn.pop_front() {
                    self.send("Page.screencastFrameAck", json!({ "sessionId": frame })).await?;
                }
            }
            Request::Resize { viewport } => {
                let viewport = viewport.bounded();
                if viewport == self.viewport {
                    return Ok(());
                }
                self.viewport = viewport;
                self.send("Page.stopScreencast", json!({})).await?;
                self.send("Emulation.setDeviceMetricsOverride", input::metrics(viewport)).await?;
                self.send("Page.startScreencast", input::screencast(viewport)).await?;
            }
            Request::Pointer { kind, right, .. } => {
                let Some(event) = input::pointer(&request, self.viewport, self.held) else { return Ok(()) };
                if *kind == PointerKind::Up {
                    self.held = None;
                    self.ask("Input.dispatchMouseEvent", event, Awaited::Acted).await?;
                } else {
                    if *kind == PointerKind::Down {
                        self.held = Some(*right);
                    }
                    self.send("Input.dispatchMouseEvent", event).await?;
                }
            }
            Request::Text { text } => {
                if let Some(event) = input::text(text) {
                    self.send("Input.insertText", event).await?;
                }
            }
            Request::Key { key, modifiers } => {
                let moves_focus = matches!(key.as_str(), "Tab" | "Enter" | "Escape");
                for event in input::key(key, *modifiers).into_iter().flatten() {
                    if moves_focus {
                        self.ask("Input.dispatchKeyEvent", event, Awaited::Acted).await?;
                    } else {
                        self.send("Input.dispatchKeyEvent", event).await?;
                    }
                }
            }
            Request::Choose { index } => {
                self.send("Runtime.evaluate", json!({ "expression": choose_script(*index) })).await?;
            }
            Request::Travel { to: Travel::Reload } => {
                self.send("Page.reload", json!({})).await?;
            }
            Request::Travel { to } => {
                let step = if *to == Travel::Back { -1 } else { 1 };
                let wanted = self.history["currentIndex"].as_i64().map(|current| current + step).and_then(|index| usize::try_from(index).ok());
                let entry = wanted.and_then(|index| self.history["entries"][index]["id"].as_i64());
                if let Some(id) = entry {
                    self.send("Page.navigateToHistoryEntry", json!({ "entryId": id })).await?;
                }
            }
            Request::Go { path } => {
                if let Some(url) = input::page_url(&self.origin, path) {
                    self.send("Page.navigate", json!({ "url": url })).await?;
                }
            }
            Request::Dialog { accept, text } => {
                let text: String = text.chars().take(2000).collect();
                self.send("Page.handleJavaScriptDialog", json!({ "accept": accept, "promptText": text })).await?;
            }
        }
        Ok(())
    }

    async fn look_at_focus(&mut self) -> Result<(), String> {
        self.ask("Runtime.evaluate", json!({ "expression": FOCUS_SCRIPT, "returnByValue": true }), Awaited::Focus).await
    }

    async fn handle_event(&mut self, socket: &mut WebSocket, mut event: Value) -> Result<(), String> {
        if let Some(id) = event["id"].as_u64() {
            let Some(position) = self.awaited.iter().position(|(awaited, _)| *awaited == id) else { return Ok(()) };
            let (_, awaited) = self.awaited.swap_remove(position);
            return self.handle_answer(socket, awaited, event["result"].take()).await;
        }
        let params = event["params"].take();
        match event["method"].as_str().unwrap_or_default() {
            "Page.screencastFrame" => {
                let Some(picture) = params["data"].as_str().and_then(|data| STANDARD.decode(data).ok()) else { return Ok(()) };
                self.undrawn.push_back(params["sessionId"].clone());
                if socket.send(Message::Binary(picture.into())).await.is_err() {
                    return Ok(());
                }
            }
            "Page.frameNavigated" if params["frame"].get("parentId").is_none() => {
                self.main_frame = params["frame"]["id"].as_str().unwrap_or_default().to_string();
                self.held = None;
                self.ask("Page.getNavigationHistory", json!({}), Awaited::History).await?;
            }
            "Page.navigatedWithinDocument" if params["frameId"] == self.main_frame.as_str() => {
                self.ask("Page.getNavigationHistory", json!({}), Awaited::History).await?;
            }
            "Page.loadEventFired" => self.ask("Page.getNavigationHistory", json!({}), Awaited::History).await?,
            "Page.frameStartedLoading" | "Page.frameStoppedLoading" if params["frameId"] == self.main_frame.as_str() => {
                tell(socket, json!({ "type": "loading", "loading": event["method"] == "Page.frameStartedLoading" })).await;
            }
            "Page.javascriptDialogOpening" => {
                if params["type"] == "beforeunload" {
                    self.send("Page.handleJavaScriptDialog", json!({ "accept": true })).await?;
                    return Ok(());
                }
                tell(socket, json!({ "type": "dialog", "kind": params["type"], "message": params["message"], "value": params["defaultPrompt"] })).await;
            }
            "Page.javascriptDialogClosed" => { tell(socket, json!({ "type": "dialogClosed" })).await; }
            "Page.fileChooserOpened" => { tell(socket, json!({ "type": "notice", "message": "Choosing a file is not possible in a live view." })).await; }
            "Inspector.targetCrashed" => return Err("The page crashed. Open it again.".into()),
            "Target.targetCreated" | "Target.targetInfoChanged" => self.adopt_popup(&params["targetInfo"]).await?,
            _ => {}
        }
        Ok(())
    }

    /// There is one picture, so a page that opens in a new tab replaces the current one.
    async fn adopt_popup(&mut self, target: &Value) -> Result<(), String> {
        let Some(id) = target["targetId"].as_str().filter(|id| target["type"] == "page" && *id != self.target) else { return Ok(()) };
        let url = target["url"].as_str().unwrap_or_default();
        if !is_web_page(url) {
            return Ok(()); // It has no address yet; targetInfoChanged brings it.
        }
        self.write("Target.closeTarget", json!({ "targetId": id }), None).await?;
        self.send("Page.navigate", json!({ "url": url })).await?;
        Ok(())
    }

    async fn handle_answer(&mut self, socket: &mut WebSocket, awaited: Awaited, result: Value) -> Result<(), String> {
        match awaited {
            Awaited::Acted => self.look_at_focus().await?,
            Awaited::Focus => {
                let focus = &result["result"]["value"];
                let options = focus["options"].as_array().map(|options| options.iter().take(MAX_OPTIONS).cloned().collect::<Vec<_>>());
                tell(socket, json!({ "type": "focus", "editable": focus["editable"] == true, "options": options, "selected": focus["selected"] })).await;
            }
            Awaited::History => {
                self.history = result;
                let current = self.history["currentIndex"].as_u64().unwrap_or_default() as usize;
                let entries = self.history["entries"].as_array().map(Vec::as_slice).unwrap_or_default();
                let Some(entry) = entries.get(current) else { return Ok(()) };
                // The blank page the browser started on is not a place to go back to.
                let back = current > 0 && entries[current - 1]["url"] != "about:blank";
                let address = entry["url"].as_str().unwrap_or_default();
                let path = address.strip_prefix(&self.origin).filter(|rest| rest.starts_with('/'));
                let page = json!({ "type": "page", "address": address, "path": path, "title": entry["title"], "back": back, "forward": current + 1 < entries.len() });
                tell(socket, page).await;
            }
        }
        Ok(())
    }
}
