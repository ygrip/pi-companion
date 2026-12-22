//! Local, persisted automation definitions and bounded run history.
use super::*;
use chrono::{DateTime, Datelike, Timelike, TimeZone, Utc};
use chrono_tz::Tz;
use std::process::Stdio;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::watch,
};

const OUTPUT_LIMIT: usize = 128 * 1024;
const DEFAULT_HISTORY_LIMIT: usize = 30;
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Command {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        cwd: Option<String>,
        #[serde(rename = "timeoutSeconds")]
        timeout_seconds: Option<u64>,
    },
    Pi {
        prompt: String,
        cwd: String,
        #[serde(rename = "timeoutSeconds")]
        timeout_seconds: Option<u64>,
    },
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Definition {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub preconditions: Vec<Action>,
    pub actions: Vec<Action>,
    #[serde(default)]
    pub post_actions: Vec<Action>,
    #[serde(default)]
    pub schedule: Option<String>,
    #[serde(default = "default_timezone")]
    pub timezone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_retries: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_interval_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_limit: Option<usize>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub automation_id: String,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub status: String,
    pub result: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}
#[derive(Default, Serialize, Deserialize)]
struct Persisted {
    definitions: Vec<Definition>,
    runs: Vec<Run>,
}
#[derive(Default)]
pub struct Store {
    data: Persisted,
    active: HashMap<String, watch::Sender<bool>>,
    last_minute: Option<u64>,
}
fn default_timezone() -> String { "UTC".into() }
fn timezone(d: &Definition) -> ApiResult<Tz> {
    d.timezone.parse().map_err(|_| bad("Timezone must be a valid IANA timezone, such as UTC or Asia/Jakarta."))
}
fn next_trigger(d: &Definition, after: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let cron = schedule(d.schedule.as_ref()?).ok()?;
    let tz = timezone(d).ok()?;
    let start = after.with_timezone(&tz).date_naive();
    // Eight years includes the longest leap-day gap around a non-leap century.
    for offset in 0..=366 * 8 {
        let date = start.checked_add_days(chrono::Days::new(offset))?;
        let dom = cron.fields[2].contains(&date.day());
        let dow = cron.fields[4].contains(&date.weekday().num_days_from_sunday());
        if !cron.fields[3].contains(&date.month()) || !(if cron.any_dom || cron.any_dow { dom && dow } else { dom || dow }) {
            continue;
        }
        let mut earliest = None;
        for hour in &cron.fields[1] {
            for minute in &cron.fields[0] {
                let local = date.and_hms_opt(*hour, *minute, 0)?;
                let candidates = tz.from_local_datetime(&local);
                for candidate in [candidates.earliest(), candidates.latest()].into_iter().flatten() {
                    let utc = candidate.with_timezone(&Utc);
                    if utc > after && cron.matches(candidate) {
                        earliest = Some(earliest.map_or(utc, |previous: DateTime<Utc>| previous.min(utc)));
                    }
                }
            }
        }
        if earliest.is_some() { return earliest; }
    }
    None
}
fn response_definition(d: &Definition) -> Value {
    let mut value = serde_json::to_value(d).expect("automation definition serializes");
    value["nextRunAt"] = if d.enabled { serde_json::json!(next_trigger(d, Utc::now()).map(|at| at.timestamp())) } else { Value::Null };
    value
}
fn bad(message: impl Into<String>) -> ApiError {
    (StatusCode::BAD_REQUEST, message.into())
}
struct Schedule {
    fields: [Vec<u32>; 5],
    any_dom: bool,
    any_dow: bool,
}
impl Schedule {
    fn matches<T: TimeZone>(&self, at: chrono::DateTime<T>) -> bool {
        let dom = self.fields[2].contains(&at.day());
        let dow = self.fields[4].contains(&at.weekday().num_days_from_sunday());
        self.fields[0].contains(&at.minute())
            && self.fields[1].contains(&at.hour())
            && self.fields[3].contains(&at.month())
            && if self.any_dom || self.any_dow {
                dom && dow
            } else {
                dom || dow
            }
    }
}
fn schedule(value: &str) -> Result<Schedule, ApiError> {
    let raw: Vec<_> = value.split_whitespace().collect();
    if raw.len() != 5 || value.len() > 256 {
        return Err(bad("Schedule must have five cron fields."));
    }
    let bounds = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)];
    let mut fields: [Vec<u32>; 5] = Default::default();
    for (index, text) in raw.iter().enumerate() {
        let (min, max) = bounds[index];
        for item in text.split(',') {
            let parts: Vec<_> = item.split('/').collect();
            if parts.len() > 2 {
                return Err(bad("Invalid cron step."));
            }
            let number = |s: &str| {
                s.parse::<u32>()
                    .map_err(|_| bad("Cron fields must use numbers, *, ranges, lists, or steps."))
            };
            let step = if parts.len() == 2 {
                number(parts[1])?
            } else {
                1
            };
            if step == 0 || step > max - min + 1 {
                return Err(bad("Invalid cron step."));
            }
            let (start, end) = if parts[0] == "*" {
                (min, max)
            } else if let Some((a, b)) = parts[0].split_once('-') {
                (number(a)?, number(b)?)
            } else {
                let n = number(parts[0])?;
                (n, if parts.len() == 2 { max } else { n })
            };
            if start < min || end > max || start > end {
                return Err(bad("Cron field out of range."));
            }
            for n in (start..=end).step_by(step as usize) {
                let n = if index == 4 && n == 7 { 0 } else { n };
                if !fields[index].contains(&n) {
                    fields[index].push(n);
                }
            }
        }
        if fields[index].is_empty() {
            return Err(bad("Empty cron field."));
        }
    }
    Ok(Schedule {
        fields,
        any_dom: raw[2].starts_with('*'),
        any_dow: raw[4].starts_with('*'),
    })
}
fn validate(d: &Definition) -> ApiResult<()> {
    if d.name.trim().is_empty() || d.name.len() > 120 {
        return Err(bad("Name must contain 1–120 characters."));
    }
    if d.actions.is_empty() || d.preconditions.len() + d.actions.len() + d.post_actions.len() > 50 {
        return Err(bad("Provide 1–50 actions."));
    }
    timezone(d)?;
    if let Some(s) = &d.schedule {
        schedule(s)?;
    }
    if d.max_retries.is_some_and(|n| n > 5) {
        return Err(bad("Max retries must be 0–5."));
    }
    if d.retry_interval_seconds
        .is_some_and(|n| n == 0 || n > 86400)
    {
        return Err(bad("Retry interval must be 1–86400 seconds."));
    }
    if d.history_limit.is_some_and(|n| n == 0 || n > 1000) {
        return Err(bad("History limit must be 1–1000 runs."));
    }
    if let Some(expression) = &d.schedule {
        let retries = d.max_retries.unwrap_or(0) as u64;
        if retries > 0
            && retries * d.retry_interval_seconds.unwrap_or(10) >= minimum_trigger_gap(expression)?
        {
            return Err(bad(
                "Total retry delay must be shorter than the shortest scheduled trigger gap.",
            ));
        }
    }
    for a in d
        .preconditions
        .iter()
        .chain(&d.actions)
        .chain(&d.post_actions)
    {
        let (text, cwd, timeout) = match a {
            Action::Command {
                command,
                args,
                cwd,
                timeout_seconds,
            } => {
                if args.len() > 100 || args.iter().any(|a| a.len() > 16384 || a.contains('\0')) {
                    return Err(bad("Invalid command arguments."));
                }
                (command, cwd.as_deref(), timeout_seconds)
            }
            Action::Pi {
                prompt,
                cwd,
                timeout_seconds,
            } => (prompt, Some(cwd.as_str()), timeout_seconds),
        };
        if text.trim().is_empty() || text.len() > 65536 || text.contains('\0') {
            return Err(bad("Invalid action."));
        }
        if cwd.is_some_and(|p| !FsPath::new(p).is_absolute() || p.contains('\0')) {
            return Err(bad("Working directory must be absolute."));
        }
        if timeout.is_some_and(|t| t == 0 || t > 86400) {
            return Err(bad("Timeout must be 1–86400 seconds."));
        }
    }
    Ok(())
}
/// Conservative daily lower bound; omitted dates can only increase trigger spacing.
fn minimum_trigger_gap(expression: &str) -> ApiResult<u64> {
    let cron = schedule(expression)?;
    let mut slots: Vec<u64> = cron.fields[1]
        .iter()
        .flat_map(|h| {
            cron.fields[0]
                .iter()
                .map(move |m| *h as u64 * 60 + *m as u64)
        })
        .collect();
    slots.sort_unstable();
    let mut gap = slots[0] + 1440 - slots.last().unwrap();
    for pair in slots.windows(2) {
        gap = gap.min(pair[1] - pair[0]);
    }
    Ok(gap * 60)
}

fn prune_history(data: &mut Persisted, id: &str, limit: usize) {
    let mut count = 0;
    data.runs.reverse();
    data.runs.retain(|run| {
        if run.automation_id == id && run.status != "running" {
            count += 1;
            count <= limit
        } else {
            true
        }
    });
    data.runs.reverse();
}

async fn persist(state: &AppState, store: &Store) -> ApiResult<()> {
    fs::create_dir_all(&state.data_dir)
        .await
        .map_err(internal_error)?;
    let bytes = serde_json::to_vec(&store.data).map_err(internal_error)?;
    let path = state.data_dir.join("automations.json");
    let tmp = state
        .data_dir
        .join(format!("automations-{}.tmp", Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&state.data_dir, std::fs::Permissions::from_mode(0o700))
            .await
            .map_err(internal_error)?;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp).await.map_err(internal_error)?;
    let result: std::io::Result<()> = async {
        file.write_all(&bytes).await?;
        file.sync_all().await?;
        drop(file);
        fs::rename(&tmp, path).await
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_file(&tmp).await;
    }
    result.map_err(internal_error)
}
pub async fn initialize(state: &AppState) -> ApiResult<()> {
    let mut store = state.automations.lock().await;
    match fs::read(state.data_dir.join("automations.json")).await {
        Ok(bytes) => {
            store.data = serde_json::from_slice(&bytes).map_err(internal_error)?;
            for d in &store.data.definitions {
                validate(d)?;
            }
            for r in &mut store.data.runs {
                if r.status == "running" {
                    r.status = "failed".into();
                    r.finished_at = Some(now_secs());
                    r.result.push_str("\nDaemon restarted before completion.");
                }
            }
            let limits: Vec<_> = store
                .data
                .definitions
                .iter()
                .map(|d| {
                    (
                        d.id.clone(),
                        d.history_limit.unwrap_or(DEFAULT_HISTORY_LIMIT),
                    )
                })
                .collect();
            for (id, limit) in limits {
                prune_history(&mut store.data, &id, limit);
            }
            persist(state, &store).await?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(internal_error(e)),
    }
    Ok(())
}
pub fn router(remote: bool) -> Router<AppState> {
    let router = Router::new()
        .route("/api/automations", get(list))
        .route("/api/automations/{id}", get(detail))
        .route("/api/automations/{id}/start", post(start))
        .route("/api/automations/{id}/stop", post(stop))
        .route("/api/automations/{id}/runs", get(runs))
        .route("/api/automations/{id}/runs/{run}", get(run_detail));
    if remote {
        router
    } else {
        router.route("/api/automations", post(create)).route(
            "/api/automations/{id}",
            axum::routing::put(update).delete(remove),
        )
    }
}
pub async fn authenticate(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let result = match bearer_token(request.headers()) {
        Ok(token) => authorize_device(&state, token).await.map(|_| ()),
        Err(e) => Err(e),
    };
    match result {
        Ok(()) => next.run(request).await,
        Err(e) => e.into_response(),
    }
}
async fn list(State(state): State<AppState>) -> Json<Value> {
    let definitions = state.automations.lock().await.data.definitions.iter().map(response_definition).collect::<Vec<_>>();
    Json(serde_json::json!({"automations": definitions}))
}
async fn detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    state
        .automations
        .lock()
        .await
        .data
        .definitions
        .iter()
        .find(|d| d.id == id)
        .map(|d| Json(response_definition(d)))
        .ok_or((StatusCode::NOT_FOUND, "Automation not found.".into()))
}
async fn create(
    State(state): State<AppState>,
    Json(mut d): Json<Definition>,
) -> ApiResult<Json<Value>> {
    validate(&d)?;
    d.id = Uuid::new_v4().to_string();
    d.created_at = now_secs();
    d.updated_at = d.created_at;
    let mut store = state.automations.lock().await;
    if store.data.definitions.len() >= 200 {
        return Err(bad("Maximum 200 automations."));
    }
    store.data.definitions.push(d.clone());
    if let Err(e) = persist(&state, &store).await {
        store.data.definitions.pop();
        return Err(e);
    }
    Ok(Json(response_definition(&d)))
}
/// `updated_at` doubles as the definition revision. An editor sends the revision it started
/// from as `If-Match`, so a stale save cannot silently replace a newer definition.
fn check_revision(headers: &HeaderMap, current: u64) -> ApiResult<()> {
    let Some(value) = headers.get(header::IF_MATCH) else {
        return Ok(());
    };
    let expected = value
        .to_str()
        .ok()
        .and_then(|text| text.trim_matches('"').parse::<u64>().ok())
        .ok_or_else(|| bad("If-Match must be an automation revision."))?;
    if expected != current {
        return Err((
            StatusCode::PRECONDITION_FAILED,
            "This automation changed after you started editing. Review the saved version before saving.".into(),
        ));
    }
    Ok(())
}
async fn update(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(mut d): Json<Definition>,
) -> ApiResult<Json<Value>> {
    validate(&d)?;
    let mut store = state.automations.lock().await;
    let i = store
        .data
        .definitions
        .iter()
        .position(|d| d.id == id)
        .ok_or((StatusCode::NOT_FOUND, "Automation not found.".into()))?;
    let old = store.data.definitions[i].clone();
    check_revision(&headers, old.updated_at)?;
    d.id = id;
    d.created_at = old.created_at;
    // Strictly increasing, so two saves within one second still have distinct revisions.
    d.updated_at = now_secs().max(old.updated_at + 1);
    let old_runs = store.data.runs.clone();
    store.data.definitions[i] = d.clone();
    prune_history(
        &mut store.data,
        &d.id,
        d.history_limit.unwrap_or(DEFAULT_HISTORY_LIMIT),
    );
    if let Err(e) = persist(&state, &store).await {
        store.data.definitions[i] = old;
        store.data.runs = old_runs;
        return Err(e);
    }
    Ok(Json(response_definition(&d)))
}
async fn remove(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    let mut store = state.automations.lock().await;
    if store.active.contains_key(&id) {
        return Err((
            StatusCode::CONFLICT,
            "Stop the automation before deleting it.".into(),
        ));
    }
    let i = store
        .data
        .definitions
        .iter()
        .position(|d| d.id == id)
        .ok_or((StatusCode::NOT_FOUND, "Automation not found.".into()))?;
    let old = store.data.definitions.remove(i);
    let old_runs = store.data.runs.clone();
    store.data.runs.retain(|run| run.automation_id != id);
    if let Err(e) = persist(&state, &store).await {
        store.data.definitions.insert(i, old);
        store.data.runs = old_runs;
        return Err(e);
    }
    Ok(StatusCode::NO_CONTENT)
}
async fn runs(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let store = state.automations.lock().await;
    if !store.data.definitions.iter().any(|d| d.id == id) {
        return Err((StatusCode::NOT_FOUND, "Automation not found.".into()));
    }
    let mut runs: Vec<_> = store
        .data
        .runs
        .iter()
        .filter(|r| r.automation_id == id)
        .cloned()
        .collect();
    runs.reverse();
    Ok(Json(serde_json::json!({"runs":runs})))
}
async fn run_detail(
    State(state): State<AppState>,
    Path((id, run)): Path<(String, String)>,
) -> ApiResult<Json<Run>> {
    state
        .automations
        .lock()
        .await
        .data
        .runs
        .iter()
        .find(|r| r.automation_id == id && r.id == run)
        .cloned()
        .map(Json)
        .ok_or((StatusCode::NOT_FOUND, "Run not found.".into()))
}
async fn start(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Run>> {
    launch(state, id).await.map(Json)
}
async fn stop(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    let store = state.automations.lock().await;
    if !store.data.definitions.iter().any(|d| d.id == id) {
        return Err((StatusCode::NOT_FOUND, "Automation not found.".into()));
    }
    if let Some(tx) = store.active.get(&id) {
        let _ = tx.send(true);
    }
    Ok(StatusCode::NO_CONTENT)
}
async fn launch(state: AppState, id: String) -> ApiResult<Run> {
    let mut store = state.automations.lock().await;
    let d = store
        .data
        .definitions
        .iter()
        .find(|d| d.id == id)
        .cloned()
        .ok_or((StatusCode::NOT_FOUND, "Automation not found.".into()))?;
    if store.active.contains_key(&id) {
        return Err((
            StatusCode::CONFLICT,
            "Automation is already running.".into(),
        ));
    }
    let run = Run {
        id: Uuid::new_v4().to_string(),
        automation_id: id.clone(),
        started_at: now_secs(),
        finished_at: None,
        status: "running".into(),
        result: String::new(),
        session_id: None,
    };
    let (tx, rx) = watch::channel(false);
    store.active.insert(id.clone(), tx);
    store.data.runs.push(run.clone());
    if let Err(e) = persist(&state, &store).await {
        store.active.remove(&id);
        store.data.runs.pop();
        return Err(e);
    }
    drop(store);
    let run_id = run.id.clone();
    tokio::spawn(async move {
        execute(state, d, run_id, rx).await;
    });
    Ok(run)
}
fn append(out: &mut String, text: &str) {
    let left = OUTPUT_LIMIT.saturating_sub(out.len());
    let mut end = text.len().min(left);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    out.push_str(&text[..end]);
}
async fn drain<R: tokio::io::AsyncRead + Unpin>(mut reader: R) -> String {
    let mut bytes = Vec::new();
    let mut buf = [0u8; 4096];
    while let Ok(n) = reader.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let keep = n.min(OUTPUT_LIMIT.saturating_sub(bytes.len()));
        bytes.extend_from_slice(&buf[..keep]);
        // Keep draining after the capture limit so child processes never block on a full pipe.
    }
    let mut output = String::new();
    append(&mut output, &String::from_utf8_lossy(&bytes));
    output
}
async fn execute(
    state: AppState,
    d: Definition,
    run_id: String,
    mut cancel: watch::Receiver<bool>,
) {
    let mut result = String::new();
    let mut status = "succeeded";
    for (phase, actions) in [
        ("precondition", &d.preconditions),
        ("action", &d.actions),
        ("post-action", &d.post_actions),
    ] {
        if phase == "action" && status != "succeeded" {
            continue;
        }
        for action in actions {
            if *cancel.borrow() {
                status = "stopped";
                break;
            }
            append(&mut result, &format!("\n[{phase}]\n"));
            match execute_with_retry(&state, &d, &run_id, action, phase, &mut cancel).await {
                Ok(text) => append(&mut result, &text),
                Err((kind, text)) => {
                    append(&mut result, &text);
                    status = if kind == "stopped" {
                        "stopped"
                    } else if phase == "precondition" {
                        "skipped"
                    } else {
                        "failed"
                    };
                    break;
                }
            }
        }
        // Finalize failures/skips too, but cancellation stops everything.
        if status == "stopped" {
            break;
        }
    }
    let mut store = state.automations.lock().await;
    if let Some(run) = store.data.runs.iter_mut().find(|r| r.id == run_id) {
        run.result = result;
        run.status = status.into();
        run.finished_at = Some(now_secs());
    }
    store.active.remove(&d.id);
    let limit = store
        .data
        .definitions
        .iter()
        .find(|item| item.id == d.id)
        .and_then(|item| item.history_limit)
        .unwrap_or(DEFAULT_HISTORY_LIMIT);
    prune_history(&mut store.data, &d.id, limit);
    if let Err((_, e)) = persist(&state, &store).await {
        tracing::error!("Cannot persist automation completion: {e}");
    }
}
/// Only main actions are retried. A skip is a gate decision, not a transient failure.
/// Completed steps never repeat. The user explicitly opts into repeated side effects.
async fn execute_with_retry(
    state: &AppState,
    definition: &Definition,
    run_id: &str,
    action: &Action,
    phase: &str,
    cancel: &mut watch::Receiver<bool>,
) -> Result<String, (&'static str, String)> {
    let retries = if phase == "action" {
        definition.max_retries.unwrap_or(0)
    } else {
        0
    };
    let interval = definition.retry_interval_seconds.unwrap_or(10);
    let mut output = String::new();
    for attempt in 0..=retries {
        if *cancel.borrow() {
            return Err(("stopped", output));
        }
        match execute_action(state, &definition.id, run_id, action, cancel).await {
            Ok(text) => {
                append(&mut output, &text);
                return Ok(output);
            }
            Err((kind, text)) => {
                append(&mut output, &text);
                if kind == "stopped" || attempt == retries {
                    return Err((kind, output));
                }
                if definition.schedule.is_some() {
                    let now = Utc::now();
                    let remaining = next_trigger(definition, now).map(|next| next.timestamp() - now.timestamp());
                    if remaining.is_some_and(|seconds| seconds <= interval as i64) {
                        append(
                            &mut output,
                            "\nRetry skipped: next scheduled run is too close.\n",
                        );
                        return Err((kind, output));
                    }
                }
                append(
                    &mut output,
                    &format!(
                        "\nRetry {}/{} in {} seconds (failed action only).\n",
                        attempt + 1,
                        retries,
                        interval
                    ),
                );
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_secs(interval)) => {},
                    _ = cancel.changed() => { return Err(("stopped", output)); }
                }
            }
        }
    }
    unreachable!()
}

async fn execute_action(
    state: &AppState,
    id: &str,
    run: &str,
    a: &Action,
    cancel: &mut watch::Receiver<bool>,
) -> Result<String, (&'static str, String)> {
    execute_action_program(state, id, run, a, cancel, FsPath::new("pi")).await
}
async fn execute_action_program(
    state: &AppState,
    id: &str,
    run: &str,
    a: &Action,
    cancel: &mut watch::Receiver<bool>,
    pi_program: &FsPath,
) -> Result<String, (&'static str, String)> {
    if *cancel.borrow() {
        return Err(("stopped", "Stopped by user.".into()));
    }
    let (mut cmd, timeout) = match a {
        Action::Command {
            command,
            args,
            cwd,
            timeout_seconds,
        } => {
            let mut c = Command::new(command);
            c.args(args);
            if let Some(cwd) = cwd {
                c.current_dir(cwd);
            }
            (c, timeout_seconds.unwrap_or(3600))
        }
        Action::Pi {
            prompt,
            cwd,
            timeout_seconds,
        } => {
            let mut c = Command::new(pi_program);
            c.args(["--mode", "rpc", "--no-session"]);
            c.current_dir(cwd);
            c.env("PI_COMPANION_AUTOMATION_ID", id)
                .env("PI_COMPANION_AUTOMATION_RUN_ID", run)
                .env("PI_COMPANION_ADMIN_ADDR", local_addr());
            let _ = prompt;
            (c, timeout_seconds.unwrap_or(3600))
        }
    };
    let is_pi = matches!(a, Action::Pi { .. });
    cmd.stdin(if is_pi { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn().map_err(|e| ("failed", e.to_string()))?;
    let pid = child.id();
    let mut stdin = child.stdin.take();
    let prompt_record = if let Action::Pi { prompt, .. } = a {
        Some(format!(
            "{}\n",
            serde_json::json!({"id":"automation-prompt","type":"prompt","message":prompt})
        ))
    } else {
        None
    };
    // Read both streams continuously; only agent_settled completes a Pi action.
    let stdout = child.stdout.take().unwrap();
    let stderr = tokio::spawn(drain(child.stderr.take().unwrap()));
    let session_id = Uuid::new_v4().to_string();
    let (tx, mut commands) = mpsc::unbounded_channel::<Value>();
    if let Action::Pi { cwd, .. } = a {
        let snapshot = serde_json::json!({"id":session_id,"name":"Automation", "shortTitle":"Automation run", "cwd":cwd,"pid":pid,"status":"active","remoteEnabled":true,"readOnly":true,"automationId":id,"automationRunId":run,"connectedAt":chrono::Utc::now().to_rfc3339(),"asks":[]});
        state.sessions.write().await.insert(
            session_id.clone(),
            Session {
                snapshot: snapshot.clone(),
                command_tx: Some(tx),
            },
        );
        broadcast(
            state,
            serde_json::json!({"type":"session.register","session":snapshot}),
        );
        let mut store = state.automations.lock().await;
        if let Some(r) = store.data.runs.iter_mut().find(|r| r.id == run) {
            r.session_id = Some(session_id.clone());
        }
        let _ = persist(state, &store).await;
    }
    let reader_state = state.clone();
    let reader_session = session_id.clone();
    let output = tokio::spawn(async move {
        if !is_pi {
            return (drain(stdout).await, false);
        }
        if let (Some(record), Some(input)) = (prompt_record, stdin.as_mut()) {
            if let Err(error) = input.write_all(record.as_bytes()).await {
                return (error.to_string(), false);
            }
        }
        use tokio::io::{AsyncBufReadExt, BufReader};
        let mut lines = BufReader::new(stdout).lines();
        let mut result = String::new();
        let mut asks: HashMap<String, String> = HashMap::new();
        let mut failed = false;
        let mut ask_deadlines: HashMap<String, tokio::time::Instant> = HashMap::new();
        loop {
            let next_ask_deadline = ask_deadlines
                .values()
                .min()
                .copied()
                .unwrap_or_else(|| tokio::time::Instant::now() + Duration::from_secs(86400));
            let line = tokio::select! {
                _=tokio::time::sleep_until(next_ask_deadline)=>{
                    let expired:Vec<_>=ask_deadlines.iter().filter(|(_,at)|**at<=tokio::time::Instant::now()).map(|(id,_)|id.clone()).collect();
                    for id in expired {ask_deadlines.remove(&id);asks.remove(&id);clear_ask(&reader_state,&reader_session,&id).await;}continue;
                }
                line=lines.next_line()=>match line{Ok(Some(line))=>line,_=>break},
                command=commands.recv()=>{
                    let Some(command)=command else{break};let command=&command["command"];
                    let request=command["requestId"].as_str().unwrap_or_default();
                    if let Some(method)=asks.remove(request){
                        ask_deadlines.remove(request);
                        let answer=command["answers"][request].as_array().and_then(|a|a.first()).and_then(Value::as_str).unwrap_or_default();
                        let response=if command["type"]=="ask_cancel"{serde_json::json!({"type":"extension_ui_response","id":request,"cancelled":true})}
                        else if method=="confirm"{serde_json::json!({"type":"extension_ui_response","id":request,"confirmed":answer=="Yes"})}
                        else{serde_json::json!({"type":"extension_ui_response","id":request,"value":answer})};
                        if let Some(input)=stdin.as_mut(){let _=input.write_all(format!("{response}\n").as_bytes()).await;}
                        clear_ask(&reader_state,&reader_session,request).await;
                    }continue;
                }
            };
            if let Ok(event) = serde_json::from_str::<Value>(&line) {
                if event["type"] == "extension_ui_request" {
                    let method = event["method"].as_str().unwrap_or_default();
                    let request = event["id"].as_str().unwrap_or_default();
                    if matches!(method, "select" | "input" | "editor" | "confirm") {
                        asks.insert(request.into(), method.into());
                        if let Some(timeout) = event["timeout"].as_u64() {
                            ask_deadlines.insert(
                                request.into(),
                                tokio::time::Instant::now()
                                    + Duration::from_millis(timeout.min(86400000)),
                            );
                        }
                        let options = if method == "confirm" {
                            vec![
                                serde_json::json!({"label":"Yes"}),
                                serde_json::json!({"label":"No"}),
                            ]
                        } else {
                            event["options"]
                                .as_array()
                                .map(|a| a.iter().map(|v| serde_json::json!({"label":v})).collect())
                                .unwrap_or_default()
                        };
                        let ask = serde_json::json!({"requestId":request,"source":if method=="editor"{"input"}else{method},"title":event["title"],"createdAt":chrono::Utc::now().to_rfc3339(),"questions":[{"id":request,"question":event["message"].as_str().or(event["title"].as_str()).unwrap_or("Question"),"options":options,"allowCustom":matches!(method,"input"|"editor"),"placeholder":event["placeholder"]}]});
                        let mut sessions = reader_state.sessions.write().await;
                        if let Some(s) = sessions.get_mut(&reader_session) {
                            let list = s.snapshot["asks"].as_array_mut().unwrap();
                            list.push(ask);
                            let patch = serde_json::json!({"asks":list});
                            broadcast(
                                &reader_state,
                                serde_json::json!({"type":"session.update","sessionId":reader_session,"patch":patch}),
                            );
                        }
                    }
                }
                if matches!(
                    event["type"].as_str(),
                    Some("tool_execution_start" | "tool_execution_end")
                ) {
                    let start = event["type"] == "tool_execution_start";
                    let result = event["result"]["content"]
                        .as_array()
                        .map(|parts| {
                            parts
                                .iter()
                                .filter_map(|part| part["text"].as_str())
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .unwrap_or_else(|| event["result"].to_string());
                    let payload = if start {
                        serde_json::json!({"toolCallId":event["toolCallId"],"toolName":event["toolName"],"input":event["args"],"args":event["args"].to_string()})
                    } else {
                        serde_json::json!({"toolCallId":event["toolCallId"],"toolName":event["toolName"],"result":result,"isError":event["isError"]})
                    };
                    let message = serde_json::json!({"type":"event","event":if start{"tool.start"}else{"tool.end"},"payload":payload});
                    let message = reader_state
                        .activity
                        .write()
                        .await
                        .record(&reader_session, message);
                    broadcast(
                        &reader_state,
                        serde_json::json!({"type":"bridge.event","sessionId":reader_session,"message":message}),
                    );
                }
                if event["type"] == "message_update"
                    && event["assistantMessageEvent"]["type"] == "text_delta"
                {
                    let message = serde_json::json!({"type":"event","event":"assistant.delta","payload":{"kind":"text","delta":event["assistantMessageEvent"]["delta"]}});
                    let message = reader_state
                        .activity
                        .write()
                        .await
                        .record(&reader_session, message);
                    broadcast(
                        &reader_state,
                        serde_json::json!({"type":"bridge.event","sessionId":reader_session,"message":message}),
                    );
                }
                if event["type"] == "message_end" && event["message"]["role"] == "assistant" {
                    result.clear();
                    if let Some(parts) = event["message"]["content"].as_array() {
                        for p in parts {
                            if let Some(text) = p["text"].as_str() {
                                append(&mut result, text);
                                append(&mut result, "\n");
                            }
                        }
                    }
                    failed = matches!(
                        event["message"]["stopReason"].as_str(),
                        Some("error" | "aborted" | "length")
                    );
                }
                if event["type"] == "agent_settled" {
                    let aborted = event["aborted"].as_bool().unwrap_or(false);
                    return (result, !failed && !aborted);
                }
                if event["type"] == "response" && event["success"] == false {
                    append(&mut result, &line);
                    return (result, false);
                }
                if event["type"] == "response"
                    && event["command"] == "prompt"
                    && event["data"]["disposition"] == "handled"
                {
                    return (result, true);
                }
            }
        }
        (result, false)
    });
    let mut output = output;
    let outcome = tokio::select! {
        _=cancel.changed()=>Err(("stopped","Stopped by user.".into())),
        _=tokio::time::sleep_until(deadline)=>Err(("failed","Action timed out.".into())),
        value=&mut output=>{
            let (text,finished)=value.unwrap_or_default();
            if is_pi {if finished{Ok(text)}else{Err(("failed",text))}}
            else {tokio::select!{ _=cancel.changed()=>Err(("stopped","Stopped by user.".into())), _=tokio::time::sleep_until(deadline)=>Err(("failed","Action timed out.".into())), status=child.wait()=>match status {Ok(s) if s.success()=>Ok(text),Ok(s)=>Err(("failed",format!("{text}\nExit status: {s}"))),Err(e)=>Err(("failed",e.to_string()))}}}
        }
    };
    #[cfg(unix)]
    if let Some(pid) = pid {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    if let Some(pid) = pid {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .status()
            .await;
    }
    let _ = child.kill().await;
    let _ = child.wait().await;
    output.abort();
    if is_pi {
        let mut sessions = state.sessions.write().await;
        if let Some(s) = sessions.get_mut(&session_id) {
            s.command_tx = None;
            s.snapshot["status"] = Value::from("stopped");
            s.snapshot["asks"] = serde_json::json!([]);
            s.snapshot["disconnectedAt"] = Value::from(now_secs());
            broadcast(
                state,
                serde_json::json!({"type":"session.update","sessionId":session_id,"patch":{"status":"stopped","asks":[]}}),
            );
        }
    }
    let error = tokio::time::timeout(Duration::from_secs(2), stderr)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    let _ = state;
    match outcome {
        Ok(mut text) => {
            append(&mut text, &error);
            Ok(text)
        }
        Err((kind, mut text)) => {
            append(&mut text, &error);
            Err((kind, text))
        }
    }
}
async fn clear_ask(state: &AppState, session: &str, request: &str) {
    let mut sessions = state.sessions.write().await;
    if let Some(s) = sessions.get_mut(session) {
        if let Some(list) = s.snapshot["asks"].as_array_mut() {
            list.retain(|a| a["requestId"] != request);
            broadcast(
                state,
                serde_json::json!({"type":"session.update","sessionId":session,"patch":{"asks":list}}),
            );
        }
    }
}
pub async fn cancel_all(state: &AppState) {
    {
        let store = state.automations.lock().await;
        for tx in store.active.values() {
            let _ = tx.send(true);
        }
    }
    // Keep the runtime alive until cancellation has killed child process groups and saved history.
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if state.automations.lock().await.active.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
}
pub async fn tick(state: &AppState) {
    let minute = now_secs() / 60;
    let due = {
        let mut store = state.automations.lock().await;
        if store.last_minute == Some(minute) {
            return;
        }
        store.last_minute = Some(minute);
        let at = chrono::DateTime::from_timestamp((minute * 60) as i64, 0).unwrap();
        store
            .data
            .definitions
            .iter()
            .filter(|d| {
                d.enabled
                    && !store.active.contains_key(&d.id)
                    && d.schedule
                        .as_ref()
                        .is_some_and(|s| timezone(d).is_ok_and(|tz| schedule(s).is_ok_and(|cron| cron.matches(at.with_timezone(&tz)))))
            })
            .map(|d| d.id.clone())
            .collect::<Vec<_>>()
    };
    for id in due {
        if let Err((_, e)) = launch(state.clone(), id).await {
            tracing::warn!("Scheduled automation could not start: {e}");
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn timezone_defaults_and_invalid_zones_are_rejected() {
        let mut d = retry_definition();
        assert_eq!(d.timezone, "UTC");
        d.timezone = "Invalid/Zone".into();
        assert!(validate(&d).is_err());
    }
    #[test]
    fn next_trigger_observes_timezone_and_dst() {
        let mut d = retry_definition();
        d.schedule = Some("0 9 * * *".into());
        d.timezone = "Asia/Jakarta".into();
        let instant = |text: &str| DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc);
        assert_eq!(next_trigger(&d, instant("2026-01-01T00:00:00Z")), Some(instant("2026-01-01T02:00:00Z")));
        d.timezone = "America/New_York".into();
        d.schedule = Some("30 2 * * *".into());
        assert_eq!(next_trigger(&d, instant("2026-03-08T05:00:00Z")), Some(instant("2026-03-09T06:30:00Z")));
        d.schedule = Some("30 1 * * *".into());
        assert_eq!(next_trigger(&d, instant("2026-11-01T05:30:00Z")), Some(instant("2026-11-01T06:30:00Z")));
        d.enabled = false;
        assert!(response_definition(&d)["nextRunAt"].is_null());
    }
    #[test]
    fn validates_cron() {
        assert!(schedule("* * * * *").is_ok());
        assert!(schedule("* * * * * *").is_err());
        assert!(schedule("invalid").is_err());
    }
    #[test]
    fn bounds_utf8() {
        let mut s = String::new();
        append(&mut s, &"é".repeat(OUTPUT_LIMIT));
        assert!(s.len() <= OUTPUT_LIMIT);
    }
    #[test]
    fn cron_uses_unix_weekdays_and_day_or_semantics() {
        let monday = chrono::DateTime::parse_from_rfc3339("2026-10-12T09:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        assert!(schedule("0 9 * * 1-5").unwrap().matches(monday));
        assert!(!schedule("0 9 * * 0,7").unwrap().matches(monday));
        assert!(schedule("*/15 9 1 * 1").unwrap().matches(monday));
        assert!(!schedule("*/15 9 * * 2").unwrap().matches(monday));
        for invalid in [
            "60 * * * *",
            "* 24 * * *",
            "* * 0 * *",
            "* * * 13 *",
            "* * * * 8",
            "*/0 * * * *",
            "1-0 * * * *",
        ] {
            assert!(schedule(invalid).is_err(), "{invalid}");
        }
    }
    #[cfg(unix)]
    fn isolated_state() -> AppState {
        let root = std::env::temp_dir().join(format!("companion-automation-{}", Uuid::new_v4()));
        AppState::new(
            config::Persisted::default(),
            root.join("tmp"),
            root.join("data"),
            None,
            vec![],
        )
    }
    fn retry_definition() -> Definition {
        serde_json::from_value(serde_json::json!({"name":"Retry", "actions":[{"type":"command","command":"false","args":[]}], "maxRetries":2,"retryIntervalSeconds":1})).unwrap()
    }
    #[test]
    fn retention_keeps_latest_finished_runs_and_other_automations() {
        let mut data = Persisted::default();
        for i in 0..40 {
            data.runs.push(Run {
                id: i.to_string(),
                automation_id: "a".into(),
                started_at: i,
                finished_at: Some(i),
                status: "succeeded".into(),
                result: String::new(),
                session_id: None,
            });
        }
        let mut other = data.runs[0].clone();
        other.automation_id = "b".into();
        data.runs.push(other);
        prune_history(&mut data, "a", DEFAULT_HISTORY_LIMIT);
        assert_eq!(
            data.runs.iter().filter(|r| r.automation_id == "a").count(),
            30
        );
        assert_eq!(data.runs[0].id, "10");
        prune_history(&mut data, "a", 3);
        assert_eq!(
            data.runs
                .iter()
                .filter(|r| r.automation_id == "a")
                .map(|r| r.id.as_str())
                .collect::<Vec<_>>(),
            ["37", "38", "39"]
        );
        assert_eq!(
            data.runs.iter().filter(|r| r.automation_id == "b").count(),
            1
        );
    }
    #[test]
    fn retry_delay_must_fit_schedule() {
        assert_eq!(minimum_trigger_gap("30 3,6,9 * * 1-5").unwrap(), 10800);
        let mut d = retry_definition();
        d.schedule = Some("* * * * *".into());
        d.max_retries = Some(5);
        d.retry_interval_seconds = None;
        assert!(validate(&d).is_ok()); // default 10 seconds × 5 < 60 seconds
        d.retry_interval_seconds = Some(12);
        assert!(validate(&d).is_err());
        d.history_limit = Some(0);
        assert!(validate(&d).is_err());
    }
    #[test]
    fn retry_policy_is_optional_and_bounded() {
        let mut d = retry_definition();
        assert!(validate(&d).is_ok());
        d.max_retries = Some(6);
        assert!(validate(&d).is_err());
        d.max_retries = None;
        d.retry_interval_seconds = Some(0);
        assert!(validate(&d).is_err());
        d.retry_interval_seconds = None;
        assert!(validate(&d).is_ok());
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn retry_repeats_failed_action_only_and_cancel_interrupts_delay() {
        let state = isolated_state();
        let d = retry_definition();
        let (_tx, mut rx) = watch::channel(false);
        let result = execute_with_retry(&state, &d, "r", &d.actions[0], "action", &mut rx)
            .await
            .unwrap_err();
        assert_eq!(result.0, "failed");
        assert_eq!(result.1.matches("Retry ").count(), 2);
        for phase in ["precondition", "post-action"] {
            let result = execute_with_retry(&state, &d, "r", &d.actions[0], phase, &mut rx)
                .await
                .unwrap_err();
            assert!(!result.1.contains("Retry "));
        }
        let mut d = d;
        d.retry_interval_seconds = Some(60);
        let (tx, mut rx) = watch::channel(false);
        let start = tokio::time::Instant::now();
        let task = tokio::spawn(async move {
            execute_with_retry(&state, &d, "r", &d.actions[0], "action", &mut rx).await
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        tx.send(true).unwrap();
        assert_eq!(task.await.unwrap().unwrap_err().0, "stopped");
        assert!(start.elapsed() < Duration::from_secs(3));
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn failed_action_can_succeed_on_retry() {
        let state = isolated_state();
        fs::create_dir_all(&state.data_dir).await.unwrap();
        let mut d = retry_definition();
        d.actions[0] = Action::Command {
            command: "sh".into(),
            args: vec![
                "-c".into(),
                "if test -f tried; then echo recovered; else touch tried; exit 1; fi".into(),
            ],
            cwd: Some(state.data_dir.to_string_lossy().into()),
            timeout_seconds: Some(2),
        };
        let (_tx, mut rx) = watch::channel(false);
        let output = execute_with_retry(&state, &d, "r", &d.actions[0], "action", &mut rx)
            .await
            .unwrap();
        assert!(output.contains("recovered"));
        assert_eq!(output.matches("Retry ").count(), 1);
        fs::remove_dir_all(&state.data_dir).await.unwrap();
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn command_stdin_is_closed_and_timeout_is_total() {
        let state = isolated_state();
        let (_tx, mut rx) = watch::channel(false);
        let action = Action::Command {
            command: "cat".into(),
            args: vec![],
            cwd: None,
            timeout_seconds: Some(1),
        };
        assert!(execute_action(&state, "a", "r", &action, &mut rx)
            .await
            .is_ok());
        let action = Action::Command {
            command: "sh".into(),
            args: vec!["-c".into(), "exec 1>&-; sleep 30".into()],
            cwd: None,
            timeout_seconds: Some(1),
        };
        let start = tokio::time::Instant::now();
        assert_eq!(
            execute_action(&state, "a", "r", &action, &mut rx)
                .await
                .unwrap_err()
                .0,
            "failed"
        );
        assert!(start.elapsed() < Duration::from_secs(4));
    }
    #[cfg(unix)]
    async fn run_pi_events(events: &[Value]) -> Result<String, (&'static str, String)> {
        use std::os::unix::fs::PermissionsExt;
        let state = isolated_state();
        fs::create_dir_all(&state.data_dir).await.unwrap();
        let records = events
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(state.data_dir.join("events.jsonl"), format!("{records}\n"))
            .await
            .unwrap();
        let binary = state.data_dir.join("fake-pi");
        fs::write(&binary, "#!/bin/sh\nread -r prompt\ncat events.jsonl\n")
            .await
            .unwrap();
        fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700))
            .await
            .unwrap();
        let action = Action::Pi {
            prompt: "Review".into(),
            cwd: state.data_dir.to_string_lossy().into(),
            timeout_seconds: Some(5),
        };
        let (_tx, mut rx) = watch::channel(false);
        let result = execute_action_program(&state, "a", "r", &action, &mut rx, &binary).await;
        fs::remove_dir_all(state.data_dir.parent().unwrap())
            .await
            .unwrap();
        result
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn rpc_completion_uses_final_assistant_and_settled_abort_status() {
        let cases: &[(&str, &[&str], Option<bool>, bool)] = &[
            ("abort without assistant", &[], Some(true), false),
            (
                "abort after successful assistant",
                &["stop"],
                Some(true),
                false,
            ),
            (
                "explicit non-aborted settlement",
                &["stop"],
                Some(false),
                true,
            ),
            (
                "legacy settlement without abort flag",
                &["stop"],
                None,
                true,
            ),
            ("assistant error", &["error"], None, false),
            ("assistant abort", &["aborted"], Some(false), false),
            ("unrecovered truncation", &["length"], Some(false), false),
            ("legacy unrecovered truncation", &["length"], None, false),
            (
                "truncation recovered before settlement",
                &["length", "stop"],
                Some(false),
                true,
            ),
            (
                "error recovered before settlement",
                &["error", "stop"],
                None,
                true,
            ),
        ];
        for (name, stop_reasons, aborted, expected_success) in cases {
            let mut events = Vec::new();
            for stop_reason in *stop_reasons {
                events.push(serde_json::json!({
                    "type": "message_end",
                    "message": {
                        "role": "assistant",
                        "content": [{"type": "text", "text": stop_reason}],
                        "stopReason": stop_reason
                    }
                }));
                events.push(serde_json::json!({"type": "agent_end"}));
            }
            let mut settled = serde_json::json!({"type": "agent_settled"});
            if let Some(aborted) = aborted {
                settled["aborted"] = Value::Bool(*aborted);
            }
            events.push(settled);
            let result = run_pi_events(&events).await;
            assert_eq!(result.is_ok(), *expected_success, "{name}: {result:?}");
            let text = match result {
                Ok(text) => text,
                Err((kind, text)) => {
                    assert_eq!(kind, "failed", "{name}");
                    text
                }
            };
            let expected_text = stop_reasons
                .last()
                .map(|reason| format!("{reason}\n"))
                .unwrap_or_default();
            assert_eq!(text, expected_text, "{name}");
        }
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn rpc_session_relays_asks_and_waits_for_settled_summary() {
        use std::os::unix::fs::PermissionsExt;
        let state = isolated_state();
        fs::create_dir_all(&state.data_dir).await.unwrap();
        let binary = state.data_dir.join("fake-pi");
        fs::write(&binary,r##"#!/bin/sh
read -r prompt
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Not settled yet"}],"stopReason":"stop"}}' '{"type":"agent_end"}' '{"type":"extension_ui_request","id":"ask-1","method":"select","title":"Release?","options":["Ship","Wait"]}'
read -r answer
printf '%s\n' "$answer" >&2
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Final summary"}],"stopReason":"stop"}}' '{"type":"agent_settled"}'
"##).await.unwrap();
        fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700))
            .await
            .unwrap();
        let action = Action::Pi {
            prompt: "Review".into(),
            cwd: state.data_dir.to_string_lossy().into(),
            timeout_seconds: Some(5),
        };
        let (_tx, mut rx) = watch::channel(false);
        let running_state = state.clone();
        let task = tokio::spawn(async move {
            execute_action_program(&running_state, "a", "r", &action, &mut rx, &binary).await
        });
        let session = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let sessions = state.sessions.read().await;
                let found = sessions
                    .values()
                    .find(|s| s.snapshot["asks"].as_array().is_some_and(|a| !a.is_empty()))
                    .map(|s| s.snapshot["id"].as_str().unwrap().to_owned());
                drop(sessions);
                if let Some(id) = found {
                    break id;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(state.sessions.read().await[&session].snapshot["readOnly"] == true);
        forward_browser_command(&state,&serde_json::json!({"sessionId":session,"command":{"type":"ask_answer","requestId":"ask-1","answers":{"ask-1":["Ship"]}}}).to_string(),false).await;
        let result = task.await.unwrap().unwrap();
        assert!(result.contains("Final summary"));
        assert!(!result.contains("Not settled yet"));
        assert!(result.contains("extension_ui_response"));
        assert!(result.contains("Ship"));
        let sessions = state.sessions.read().await;
        assert_eq!(sessions[&session].snapshot["status"], "stopped");
        assert!(sessions[&session].command_tx.is_none());
        drop(sessions);
        fs::remove_dir_all(state.data_dir.parent().unwrap())
            .await
            .unwrap();
    }
}
