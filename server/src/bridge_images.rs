//! Pictures a tool returned to the model (a screenshot, an image it read). The extension sends the
//! bytes once; they become session files, so the activity feed only carries their ids.

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tokio::fs;
use uuid::Uuid;

use crate::{AppState, TempFile};
use super::{COPY_QUOTA, admit_copy};

const MAX_IMAGES: usize = 4;

/// The format the bytes really have. Only raster formats every browser can show are stored.
fn raster_format(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some(("png", "image/png"));
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some(("jpg", "image/jpeg"));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some(("gif", "image/gif"));
    }
    if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some(("webp", "image/webp"));
    }
    None
}

fn image_name(requested: &str, extension: &str) -> String {
    let safe = crate::safe_file_name(requested);
    let stem = safe.rsplit_once('.').map_or(safe.as_str(), |(stem, _)| stem);
    format!("{stem}.{extension}")
}

/// Store the images of one `tool.images` message and return the feed event naming them, or
/// `None` when nothing could be kept or the bridge is off. Images share the quota of other files copied for a session.
pub async fn store_tool_images(state: &AppState, session_id: &str, message: &Value) -> Option<Value> {
    let call = message.get("toolCallId").and_then(Value::as_str)?;
    let images = message.get("images").and_then(Value::as_array)?;
    if !state.settings.read().await.bridge_enabled {
        return None;
    }
    let mut stored = Vec::new();
    for (index, image) in images.iter().take(MAX_IMAGES).enumerate() {
        let requested = image.get("name").and_then(Value::as_str).unwrap_or("image");
        let encoded = image.get("data").and_then(Value::as_str).unwrap_or_default();
        let origin = format!("tool:{call}:{index}");
        if let Some(file) = store_image(state, session_id, requested, encoded, origin).await {
            stored.push(json!({ "id": file.id, "name": file.name }));
        }
    }
    if stored.is_empty() {
        return None;
    }
    crate::notify_session_files(state, session_id).await;
    Some(json!({ "type": "event", "event": "tool.images", "payload": { "toolCallId": call, "images": stored } }))
}

async fn store_image(state: &AppState, session_id: &str, requested: &str, encoded: &str, origin: String) -> Option<TempFile> {
    let settings = state.settings.read().await.clone();
    let max_bytes = settings.max_upload_mb as usize * 1024 * 1024;
    if encoded.len() / 4 * 3 > max_bytes {
        return None;
    }
    let bytes = STANDARD.decode(encoded).ok()?;
    let (extension, mime) = raster_format(&bytes)?;
    if !settings.allows_upload_type(mime) {
        return None;
    }
    let name = image_name(requested, extension);
    let session_dir = state.temp_root.join(session_id);
    fs::create_dir_all(&session_dir).await.ok()?;
    crate::set_private_dir_permissions(&session_dir).await;
    let id = Uuid::new_v4().to_string();
    let path = session_dir.join(format!("{id}-{name}"));
    if fs::write(&path, &bytes).await.is_err() {
        let _ = fs::remove_file(&path).await;
        return None;
    }
    let file = TempFile {
        source: "agent".into(),
        id,
        name,
        path: path.to_string_lossy().to_string(),
        size: bytes.len() as u64,
        mime: mime.into(),
        created_at: crate::now_secs(),
        origin: Some(origin.clone()),
    };
    let admission = admit_copy(&mut *state.files.write().await, session_id, &origin, file.clone(), COPY_QUOTA);
    for replaced in admission.removed {
        let _ = fs::remove_file(replaced).await;
    }
    if admission.outcome.is_err() {
        let _ = fs::remove_file(&path).await;
        return None;
    }
    Some(file)
}
