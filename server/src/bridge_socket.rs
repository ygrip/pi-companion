//! WebSocket tunnel for a bridged server (dev-server reload, live review pages).
//!
//! The HTTP upgrade is relayed to the same loopback target the token was minted for, then bytes
//! are copied both ways. The tunnel ends with the token: on revocation or when its lease lapses.

use axum::{
    body::Body,
    http::{HeaderMap, HeaderName, Request, StatusCode, Uri, header},
    response::Response,
};
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::TokioIo;
use tokio::sync::{OwnedSemaphorePermit, broadcast, broadcast::error::TryRecvError, watch};

use crate::{ApiResult, AppState};
use super::{Endpoint, UPSTREAM_TIMEOUT, until_lease_expired, until_revoked};

/// Sockets stay open, so they have their own budget instead of using the request relay permits.
pub const MAX_CONCURRENT_SOCKETS: usize = 16;

const FORWARDED_HANDSHAKE_HEADERS: [&str; 4] = [
    "sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions",
];
const ANSWERED_HANDSHAKE_HEADERS: [&str; 3] = ["sec-websocket-accept", "sec-websocket-protocol", "sec-websocket-extensions"];

pub fn is_websocket(headers: &HeaderMap) -> bool {
    headers.get(header::UPGRADE).and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
}

fn upstream_request(endpoint: &Endpoint, headers: &HeaderMap, path: &str) -> ApiResult<Request<Body>> {
    let invalid = || (StatusCode::BAD_REQUEST, "That connection cannot be forwarded.".to_string());
    let uri: Uri = format!("http://{}{path}", endpoint.connect_authority).parse().map_err(|_| invalid())?;
    let mut builder = Request::builder()
        .uri(uri)
        .header(header::HOST, &endpoint.host_header)
        .header(header::ORIGIN, &endpoint.origin)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket");
    for name in FORWARDED_HANDSHAKE_HEADERS {
        for value in headers.get_all(name) {
            builder = builder.header(HeaderName::from_static(name), value);
        }
    }
    builder.body(Body::empty()).map_err(|_| invalid())
}

/// Everything that ends a tunnel: its link being revoked or lapsing, or the daemon stopping.
pub(super) struct Cancellation {
    revoked: watch::Receiver<bool>,
    lease_deadline: watch::Receiver<tokio::time::Instant>,
    shutdown: broadcast::Receiver<()>,
}

impl Cancellation {
    pub(super) fn watch(state: &AppState, endpoint: &Endpoint) -> Self {
        Self {
            revoked: endpoint.revoked.subscribe(),
            lease_deadline: endpoint.lease_deadline.subscribe(),
            shutdown: state.shutdown_tx.subscribe(),
        }
    }

    fn has_happened(&mut self) -> bool {
        *self.revoked.borrow()
            || tokio::time::Instant::now() >= *self.lease_deadline.borrow()
            || !matches!(self.shutdown.try_recv(), Err(TryRecvError::Empty))
    }

    pub(super) async fn happened(&mut self) {
        tokio::select! {
            _ = until_revoked(&mut self.revoked) => {}
            _ = until_lease_expired(&mut self.lease_deadline) => {}
            _ = self.shutdown.recv() => {}
        }
    }
}

fn link_ended() -> (StatusCode, String) {
    (StatusCode::NOT_FOUND, "This bridge link has expired. Open it again from the session.".to_string())
}

pub async fn tunnel(state: &AppState, endpoint: Endpoint, mut request: Request<Body>, path: &str) -> ApiResult<Response> {
    let permit = state.bridge_socket_permits.clone().try_acquire_owned()
        .map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "Too many bridged connections are open. Close another preview.".to_string()))?;
    let unreachable = || (StatusCode::BAD_GATEWAY, format!("Could not reach {}. Is the server still running?", endpoint.origin));
    let upstream = upstream_request(&endpoint, request.headers(), path)?;
    let mut cancellation = Cancellation::watch(state, &endpoint);
    let handshake = tokio::time::timeout(UPSTREAM_TIMEOUT, state.bridge_client.request(upstream));
    let answered = tokio::select! {
        biased;
        _ = cancellation.happened() => return Err(link_ended()),
        answered = handshake => answered,
    };
    let mut answer = answered
        .map_err(|_| (StatusCode::GATEWAY_TIMEOUT, format!("{} did not answer in time.", endpoint.origin)))?
        .map_err(|_| unreachable())?;
    if answer.status() != StatusCode::SWITCHING_PROTOCOLS {
        return Err((StatusCode::BAD_GATEWAY, format!("{} refused the WebSocket connection.", endpoint.origin)));
    }

    let mut response = Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket");
    for name in ANSWERED_HANDSHAKE_HEADERS {
        for value in answer.headers().get_all(name) {
            response = response.header(HeaderName::from_static(name), value);
        }
    }
    let response = response.body(Body::empty()).map_err(|_| unreachable())?;
    let browser = hyper::upgrade::on(&mut request);
    let server = hyper::upgrade::on(&mut answer);
    // The upstream may have answered just as the link ended.
    if cancellation.has_happened() {
        return Err(link_ended());
    }
    tokio::spawn(relay(cancellation, browser, server, permit));
    Ok(response)
}

async fn relay(mut cancellation: Cancellation, browser: OnUpgrade, server: OnUpgrade, permit: OwnedSemaphorePermit) {
    let _permit = permit;
    let copy = async {
        let (Ok(browser), Ok(server)) = tokio::join!(browser, server) else { return };
        let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(browser), &mut TokioIo::new(server)).await;
    };
    tokio::select! {
        _ = cancellation.happened() => {}
        _ = copy => {}
    }
}
