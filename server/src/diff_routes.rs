//! Where each diff preview goes. A diff can show file content that only one person asked to see,
//! so a reply returns to the connection that requested it and to nobody else.

use serde_json::Value;
use tokio::sync::mpsc;
use uuid::Uuid;

/// Unanswered requests remembered at once; the oldest are dropped first.
const MAX_PENDING: usize = 256;

pub struct Route {
    correlation_id: String,
    session_id: String,
    /// The id the requesting browser knows this request by.
    external_id: Option<String>,
    reply: mpsc::Sender<Value>,
    /// Asked by a paired device, so the answer needs the session to still be shared.
    remote: bool,
}

#[derive(Default)]
pub struct DiffRoutes {
    pending: Vec<Route>,
}

impl DiffRoutes {
    /// Replace the browser's ids in a `git_diff` command with daemon-owned ones.
    pub fn open(&mut self, session_id: &str, command: &mut Value, reply: &mpsc::Sender<Value>, remote: bool) {
        let superseded = command["supersedes"].as_str()
            .and_then(|external| self.find_own(session_id, external, reply));
        let route = Route {
            correlation_id: Uuid::new_v4().simple().to_string(),
            session_id: session_id.into(),
            external_id: command["requestId"].as_str().map(str::to_string),
            reply: reply.clone(),
            remote,
        };
        command["requestId"] = Value::from(route.correlation_id.clone());
        if let Some(object) = command.as_object_mut() {
            object.remove("supersedes");
        }
        // A connection can only cancel its own earlier request.
        if let Some(correlation_id) = superseded {
            command["supersedes"] = Value::from(correlation_id);
        }
        self.pending.retain(|route| !route.reply.is_closed());
        if self.pending.len() >= MAX_PENDING {
            self.pending.remove(0);
        }
        self.pending.push(route);
    }

    /// Claim the requester of a `git.diff` reply and restore its own request id.
    pub fn take(&mut self, session_id: &str, message: &mut Value, shared: bool) -> Option<mpsc::Sender<Value>> {
        let correlation_id = message["requestId"].as_str()?;
        let index = self.pending.iter()
            .position(|route| route.session_id == session_id && route.correlation_id == correlation_id)?;
        let route = self.pending.remove(index);
        match route.external_id {
            Some(external_id) => message["requestId"] = Value::from(external_id),
            None => {
                message.as_object_mut()?.remove("requestId");
            }
        }
        if route.remote && !shared {
            return None;
        }
        Some(route.reply)
    }

    fn find_own(&self, session_id: &str, external_id: &str, reply: &mpsc::Sender<Value>) -> Option<String> {
        self.pending.iter()
            .find(|route| route.session_id == session_id
                && route.external_id.as_deref() == Some(external_id)
                && route.reply.same_channel(reply))
            .map(|route| route.correlation_id.clone())
    }
}
