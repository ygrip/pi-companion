//! Delivery receipts for messages a browser asked a session to run.
//!
//! One receipt per (device, session, request id) makes a repeated request idempotent. Receipts
//! hold no message text, live in memory, expire and are bounded.

use serde_json::{json, Value};

use crate::submission_ids;

const RETENTION_MS: u64 = 24 * 60 * 60 * 1000;
const MAX_PER_SESSION: usize = 100;
const MAX_WAITING_PER_SESSION: usize = 32;
const MAX_TOTAL: usize = 2000;

const NO_OWNER: &str = "";

const DISPATCHED: &str = "dispatched";
const QUEUED: &str = "queued";
const OBSERVED: &str = "observed";
const UNCONFIRMED: &str = "unconfirmed";
const LOST_CONNECTION: &str = "The Pi session disconnected before confirming this message.";

struct Receipt {
    owner: String,
    session_id: String,
    request_id: String,
    /// The id Pi knows this submission by.
    submission_id: String,
    status: String,
    message: Option<String>,
    updated_ms: u64,
}

impl Receipt {
    fn is_waiting(&self) -> bool {
        self.status == DISPATCHED || self.status == QUEUED
    }

    /// Only an unfinished or unknown outcome may still change.
    fn can_become(&self, status: &str) -> bool {
        if self.status == status {
            return false;
        }
        self.is_waiting() || (self.status == UNCONFIRMED && status != DISPATCHED)
    }

    fn view(&self) -> Value {
        json!({ "requestId": self.request_id, "status": self.status, "message": self.message, "updatedAt": self.updated_ms })
    }
}

pub enum Admission {
    /// Forward this message to Pi.
    New,
    /// Already handled: answer with what is known and do not forward again.
    Known(Value),
    /// Too many messages are still waiting for this session.
    Busy,
}

#[derive(Default)]
pub struct Store {
    receipts: Vec<Receipt>,
}

impl Store {
    pub fn admit(&mut self, owner: &str, session_id: &str, request_id: &str, now_ms: u64) -> Admission {
        self.expire(now_ms);
        if let Some(receipt) = self.find(owner, session_id, request_id) {
            return Admission::Known(receipt.view());
        }
        let waiting = self.receipts.iter().filter(|r| r.session_id == session_id && r.is_waiting()).count();
        if waiting >= MAX_WAITING_PER_SESSION {
            return Admission::Busy;
        }
        self.make_room(session_id);
        self.receipts.push(Receipt {
            owner: owner.into(),
            session_id: session_id.into(),
            request_id: request_id.into(),
            submission_id: submission_ids::internal(owner, request_id),
            status: DISPATCHED.into(),
            message: None,
            updated_ms: now_ms,
        });
        Admission::New
    }

    /// The message never left the daemon, so a retry may dispatch it.
    pub fn forget(&mut self, owner: &str, session_id: &str, request_id: &str) {
        self.receipts.retain(|r| !(r.owner == owner && r.session_id == session_id && r.request_id == request_id));
    }

    /// Apply what Pi reported. Returns whether the message became observed just now.
    pub fn report(&mut self, session_id: &str, submission_id: &str, status: &str, message: Option<&str>, now_ms: u64) -> bool {
        if status == DISPATCHED || status == QUEUED {
            self.adopt(session_id, submission_id, status, now_ms);
        }
        let mut newly_observed = false;
        for receipt in self.receipts.iter_mut().filter(|r| r.session_id == session_id && r.submission_id == submission_id) {
            if !receipt.can_become(status) {
                continue;
            }
            newly_observed |= status == OBSERVED;
            receipt.status = status.into();
            receipt.message = message.map(str::to_string);
            receipt.updated_ms = now_ms;
        }
        newly_observed
    }

    /// A restarted daemon has no receipt for a message Pi still holds. Without one, its later
    /// observation would not reach the feed. No device owns it, so it is never listed.
    fn adopt(&mut self, session_id: &str, submission_id: &str, status: &str, now_ms: u64) {
        if self.receipts.iter().any(|r| r.session_id == session_id && r.submission_id == submission_id) {
            return;
        }
        self.make_room(session_id);
        self.receipts.push(Receipt {
            owner: NO_OWNER.into(),
            session_id: session_id.into(),
            request_id: submission_ids::external(submission_id).into(),
            submission_id: submission_id.into(),
            status: status.into(),
            message: None,
            updated_ms: now_ms,
        });
    }

    /// An older bridge only answers accepted or rejected.
    pub fn report_result(&mut self, session_id: &str, submission_id: &str, status: &str, message: Option<&str>, now_ms: u64) {
        if status == "rejected" {
            self.report(session_id, submission_id, "rejected", message, now_ms);
            return;
        }
        let still_dispatched = self.receipts.iter()
            .any(|r| r.session_id == session_id && r.submission_id == submission_id && r.status == DISPATCHED);
        if status == "accepted" && still_dispatched {
            self.report(session_id, submission_id, OBSERVED, message, now_ms);
        }
    }

    pub fn disconnected(&mut self, session_id: &str, now_ms: u64) {
        for receipt in self.receipts.iter_mut().filter(|r| r.session_id == session_id && r.is_waiting()) {
            receipt.status = UNCONFIRMED.into();
            receipt.message = Some(LOST_CONNECTION.into());
            receipt.updated_ms = now_ms;
        }
    }

    pub fn list(&mut self, owner: &str, session_id: &str, now_ms: u64) -> Vec<Value> {
        self.expire(now_ms);
        self.receipts.iter()
            .filter(|r| r.owner == owner && r.session_id == session_id)
            .map(Receipt::view)
            .collect()
    }

    pub fn remove_session(&mut self, session_id: &str) {
        self.receipts.retain(|r| r.session_id != session_id);
    }

    fn find(&self, owner: &str, session_id: &str, request_id: &str) -> Option<&Receipt> {
        self.receipts.iter().find(|r| r.owner == owner && r.session_id == session_id && r.request_id == request_id)
    }

    fn expire(&mut self, now_ms: u64) {
        self.receipts.retain(|r| now_ms.saturating_sub(r.updated_ms) < RETENTION_MS);
    }

    /// Drop the oldest finished receipts first so waiting ones stay answerable.
    fn make_room(&mut self, session_id: &str) {
        let in_session = self.receipts.iter().filter(|r| r.session_id == session_id).count();
        if in_session >= MAX_PER_SESSION {
            self.drop_oldest(|r| r.session_id == session_id && !r.is_waiting());
        }
        if self.receipts.len() >= MAX_TOTAL {
            self.drop_oldest(|r| !r.is_waiting());
        }
    }

    fn drop_oldest(&mut self, matches: impl Fn(&Receipt) -> bool) {
        if let Some(index) = self.receipts.iter().position(matches) {
            self.receipts.remove(index);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;


    fn status(store: &mut Store, owner: &str, id: &str) -> Value {
        store.list(owner, "s", 10).into_iter().find(|r| r["requestId"] == id).map(|r| r["status"].clone()).unwrap_or(Value::Null)
    }

    #[test]
    fn repeats_are_known_and_receipts_are_scoped_to_their_device() {
        let mut store = Store::default();
        assert!(matches!(store.admit("phone", "s", "a", 1), Admission::New));
        assert!(matches!(store.admit("phone", "s", "a", 2), Admission::Known(_)));
        assert!(matches!(store.admit("tablet", "s", "a", 3), Admission::New));
        assert!(store.list("laptop", "s", 4).is_empty());
        assert!(store.list("phone", "other", 4).is_empty());
    }

    #[test]
    fn observation_is_reported_once_and_final_outcomes_stay() {
        let mut store = Store::default();
        store.admit("phone", "s", "a", 1);
        store.report("s", &submission_ids::internal("phone", "a"), "queued", None, 2);
        store.report_result("s", &submission_ids::internal("phone", "a"), "accepted", None, 3);
        assert_eq!(status(&mut store, "phone", "a"), "queued");
        assert!(store.report("s", &submission_ids::internal("phone", "a"), "observed", None, 4));
        assert!(!store.report("s", &submission_ids::internal("phone", "a"), "observed", None, 5));
        store.report("s", &submission_ids::internal("phone", "a"), "cancelled", None, 6);
        assert_eq!(status(&mut store, "phone", "a"), "observed");
    }

    #[test]
    fn disconnect_is_unconfirmed_until_the_session_says_otherwise() {
        let mut store = Store::default();
        store.admit("phone", "s", "a", 1);
        store.disconnected("s", 2);
        assert_eq!(status(&mut store, "phone", "a"), "unconfirmed");
        assert!(store.report("s", &submission_ids::internal("phone", "a"), "observed", None, 3));
    }

    #[test]
    fn receipts_expire_and_waiting_messages_are_bounded() {
        let mut store = Store::default();
        for index in 0..MAX_WAITING_PER_SESSION {
            assert!(matches!(store.admit("phone", "s", &index.to_string(), 1), Admission::New));
        }
        assert!(matches!(store.admit("phone", "s", "extra", 1), Admission::Busy));
        assert!(store.list("phone", "s", 1 + RETENTION_MS).is_empty());
        assert!(matches!(store.admit("phone", "s", "extra", 2 + RETENTION_MS), Admission::New));
    }
}
