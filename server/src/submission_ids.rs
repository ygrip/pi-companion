//! The bridge keys a submission by one id per session, while browsers only promise unique ids of
//! their own. The daemon hands Pi `<owner tag>-<browser id>`: the same device retrying gets the
//! same id, two devices never share one, and the browser id survives a daemon restart.

use serde_json::Value;
use sha2::{Digest, Sha256};

const TAG_LENGTH: usize = 16;

fn tag(owner: &str) -> String {
    Sha256::digest(owner.as_bytes()).iter().take(TAG_LENGTH / 2).map(|byte| format!("{byte:02x}")).collect()
}

pub fn internal(owner: &str, external_id: &str) -> String {
    format!("{}-{external_id}", tag(owner))
}

/// The browser's own id, whoever it belongs to.
pub fn external(internal_id: &str) -> &str {
    let Some((prefix, rest)) = internal_id.split_at_checked(TAG_LENGTH) else { return internal_id };
    if !prefix.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return internal_id;
    }
    rest.strip_prefix('-').unwrap_or(internal_id)
}

/// Give a device its own ids back in an event about to be sent to it.
pub fn localize(owner: &str, event: &mut Value) {
    let prefix = format!("{}-", tag(owner));
    for path in ["/patch/submissions", "/session/submissions"] {
        let Some(submissions) = event.pointer_mut(path).and_then(Value::as_array_mut) else { continue };
        for submission in submissions {
            restore(&prefix, submission.get_mut("id"));
        }
    }
    if event.pointer("/message/event").and_then(Value::as_str) == Some("command.result") {
        restore(&prefix, event.pointer_mut("/message/payload/requestId"));
    }
}

fn restore(prefix: &str, id: Option<&mut Value>) {
    let Some(id) = id else { return };
    let Some(external_id) = id.as_str().and_then(|value| value.strip_prefix(prefix)) else { return };
    *id = Value::from(external_id);
}
