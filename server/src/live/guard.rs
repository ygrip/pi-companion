//! The only way out for the browser of a live view.
//!
//! A page opened in a real browser can navigate, frame or connect anywhere. Companion's console has
//! no credentials, so a live view must never reach it, not even through a redirect, a frame, a
//! popup or a WebSocket. Checking URLs in the browser would miss some of those; a proxy sees them
//! all. It connects to this computer (except Companion and the browser's own control port) and to
//! public addresses, and refuses other machines on the local network.

use std::{
    convert::Infallible,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, atomic::{AtomicU16, Ordering}},
    time::Duration,
};

use axum::{
    body::Body,
    http::{HeaderValue, Method, Request, Response, StatusCode, Uri, header},
};
use hyper::{body::Incoming, service::service_fn};
use hyper_util::rt::TokioIo;
use tokio::{net::{TcpListener, TcpStream}, task::JoinHandle};

const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

pub struct Guard {
    pub port: u16,
    policy: Arc<Policy>,
    accept: JoinHandle<()>,
}

struct Policy {
    refused_ports: Vec<u16>,
    /// The browser's control port, known only once it runs.
    devtools_port: AtomicU16,
}

#[derive(Debug, PartialEq)]
enum Refusal {
    NotAllowed,
    Unreachable,
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [first, second, ..] = ip.octets();
    let shared = first == 100 && (64..128).contains(&second);
    !(ip.is_private() || ip.is_link_local() || ip.is_broadcast() || ip.is_multicast() || ip.is_documentation() || shared || first == 0 || first >= 240)
}

fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_public_v4(ip),
        IpAddr::V6(ip) => {
            let first = ip.segments()[0];
            // Global unicast only, without the ranges that carry an IPv4 address inside.
            (first & 0xe000) == 0x2000 && first != 0x2002 && !(first == 0x2001 && ip.segments()[1] == 0)
        }
    }
}

impl Policy {
    fn allows(&self, address: SocketAddr) -> bool {
        let port = address.port();
        if self.refused_ports.contains(&port) || self.devtools_port.load(Ordering::Relaxed) == port {
            return false;
        }
        let ip = address.ip().to_canonical();
        ip.is_loopback() || ip.is_unspecified() || is_public(ip)
    }

    /// Connect to an address that was checked after name lookup, so a name cannot hide where it leads.
    async fn dial(&self, authority: &axum::http::uri::Authority, default_port: u16) -> Result<TcpStream, Refusal> {
        let host = authority.host().trim_start_matches('[').trim_end_matches(']');
        let port = authority.port_u16().unwrap_or(default_port);
        let found = tokio::time::timeout(DIAL_TIMEOUT, tokio::net::lookup_host((host, port))).await;
        let addresses: Vec<SocketAddr> = found.map_err(|_| Refusal::Unreachable)?.map_err(|_| Refusal::Unreachable)?.collect();
        let allowed: Vec<SocketAddr> = addresses.into_iter().filter(|address| self.allows(*address)).collect();
        if allowed.is_empty() {
            return Err(Refusal::NotAllowed);
        }
        match tokio::time::timeout(DIAL_TIMEOUT, TcpStream::connect(allowed.as_slice())).await {
            Ok(Ok(stream)) => Ok(stream),
            _ => Err(Refusal::Unreachable),
        }
    }
}

impl Guard {
    pub async fn start(mut refused_ports: Vec<u16>) -> std::io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        refused_ports.push(port);
        let policy = Arc::new(Policy { refused_ports, devtools_port: AtomicU16::new(0) });
        let accept = tokio::spawn(serve(listener, policy.clone()));
        Ok(Self { port, policy, accept })
    }

    pub fn refuse_devtools(&self, port: u16) {
        self.policy.devtools_port.store(port, Ordering::Relaxed);
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        self.accept.abort();
    }
}

async fn serve(listener: TcpListener, policy: Arc<Policy>) {
    // Dropping this set with the task ends every connection of the view.
    let mut connections = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else { continue };
                let policy = policy.clone();
                connections.spawn(async move {
                    let service = service_fn(move |request| answer(policy.clone(), request));
                    let _ = hyper::server::conn::http1::Builder::new()
                        .preserve_header_case(true)
                        .serve_connection(TokioIo::new(stream), service)
                        .with_upgrades()
                        .await;
                });
            }
            Some(_) = connections.join_next() => {}
        }
    }
}

fn refusal(status: StatusCode, message: String) -> Response<Body> {
    let mut response = Response::new(Body::from(message));
    *response.status_mut() = status;
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    response
}

fn explain(refused: Refusal, authority: &str) -> Response<Body> {
    match refused {
        Refusal::NotAllowed => refusal(StatusCode::FORBIDDEN, format!("Pi Companion does not open {authority} in a live view.")),
        Refusal::Unreachable => refusal(StatusCode::BAD_GATEWAY, format!("Could not reach {authority}. Is the server still running?")),
    }
}

async fn answer(policy: Arc<Policy>, mut request: Request<Incoming>) -> Result<Response<Body>, Infallible> {
    let Some(authority) = request.uri().authority().cloned() else {
        return Ok(refusal(StatusCode::BAD_REQUEST, "This address only serves Pi Companion's live view.".into()));
    };
    if request.method() == Method::CONNECT {
        let mut server = match policy.dial(&authority, 443).await {
            Ok(stream) => stream,
            Err(refused) => return Ok(explain(refused, authority.as_str())),
        };
        let upgrade = hyper::upgrade::on(&mut request);
        tokio::spawn(async move {
            let Ok(browser) = upgrade.await else { return };
            let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(browser), &mut server).await;
        });
        return Ok(Response::new(Body::empty()));
    }
    let server = match policy.dial(&authority, 80).await {
        Ok(stream) => stream,
        Err(refused) => return Ok(explain(refused, authority.as_str())),
    };
    Ok(relay(server, request, authority.as_str()).await.unwrap_or_else(|| explain(Refusal::Unreachable, authority.as_str())))
}

async fn relay(server: TcpStream, mut request: Request<Incoming>, authority: &str) -> Option<Response<Body>> {
    let path = request.uri().path_and_query().map_or("/", |value| value.as_str());
    *request.uri_mut() = path.parse::<Uri>().ok()?;
    request.headers_mut().insert(header::HOST, HeaderValue::from_str(authority).ok()?);
    for name in ["proxy-connection", "proxy-authorization", "connection", "keep-alive"] {
        request.headers_mut().remove(name);
    }
    let (mut sender, connection) = hyper::client::conn::http1::Builder::new()
        .preserve_header_case(true)
        .handshake::<_, Incoming>(TokioIo::new(server)).await.ok()?;
    tokio::spawn(connection);
    let mut response = sender.send_request(request).await.ok()?;
    for name in ["connection", "keep-alive", "transfer-encoding"] {
        response.headers_mut().remove(name);
    }
    Some(response.map(Body::new))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn policy(refused_ports: Vec<u16>) -> Policy {
        Policy { refused_ports, devtools_port: AtomicU16::new(9222) }
    }

    #[test]
    fn only_this_computer_and_public_addresses_are_reachable() {
        let policy = policy(vec![43141]);
        for allowed in ["127.0.0.1:3000", "[::1]:5173", "0.0.0.0:8080", "[::ffff:127.0.0.1]:3000", "93.184.215.14:443", "[2606:4700::1]:443"] {
            assert!(policy.allows(allowed.parse().unwrap()), "{allowed}");
        }
        for refused in [
            "127.0.0.1:43141", "[::1]:43141", "[::ffff:127.0.0.1]:43141", "192.168.1.5:43141", "127.0.0.1:9222",
            "192.168.1.1:80", "10.0.0.8:80", "172.16.0.1:80", "169.254.169.254:80", "100.64.0.1:80", "224.0.0.1:80", "255.255.255.255:80",
            "[fe80::1]:80", "[fd00::1]:80", "[::ffff:192.168.1.1]:80", "[2002:c0a8:0101::1]:80", "[ff02::1]:80",
        ] {
            assert!(!policy.allows(refused.parse().unwrap()), "{refused}");
        }
    }

    async fn exchange(port: u16, request: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = vec![0; 4096];
        let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut response)).await.unwrap().unwrap();
        String::from_utf8_lossy(&response[..read]).to_string()
    }

    /// Answers every connection with the request line and Host it saw.
    async fn echo_server() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                tokio::spawn(async move {
                    let mut request = vec![0; 4096];
                    let read = stream.read(&mut request).await.unwrap();
                    let seen = String::from_utf8_lossy(&request[..read]).to_string();
                    let line = seen.lines().next().unwrap_or_default().to_string();
                    let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{line}", line.len()).as_bytes()).await;
                });
            }
        });
        port
    }

    #[tokio::test]
    async fn requests_and_tunnels_reach_a_local_server_but_never_companion() {
        let server = echo_server().await;
        let companion = echo_server().await;
        let guard = Guard::start(vec![companion]).await.unwrap();

        let page = exchange(guard.port, &format!("GET http://localhost:{server}/a?b=1 HTTP/1.1\r\nHost: localhost:{server}\r\n\r\n")).await;
        assert!(page.contains("200 OK") && page.contains("GET /a?b=1 HTTP/1.1"), "{page}");
        let tunnel = exchange(guard.port, &format!("CONNECT 127.0.0.1:{server} HTTP/1.1\r\nHost: 127.0.0.1:{server}\r\n\r\n")).await;
        assert!(tunnel.starts_with("HTTP/1.1 200"), "{tunnel}");

        for host in ["localhost", "127.0.0.1", "[::1]"] {
            let page = exchange(guard.port, &format!("GET http://{host}:{companion}/ HTTP/1.1\r\nHost: x\r\n\r\n")).await;
            assert!(page.starts_with("HTTP/1.1 403"), "{page}");
            let tunnel = exchange(guard.port, &format!("CONNECT {host}:{companion} HTTP/1.1\r\nHost: x\r\n\r\n")).await;
            assert!(tunnel.starts_with("HTTP/1.1 403"), "{tunnel}");
        }
        guard.refuse_devtools(server);
        let devtools = exchange(guard.port, &format!("GET http://localhost:{server}/json HTTP/1.1\r\nHost: x\r\n\r\n")).await;
        assert!(devtools.starts_with("HTTP/1.1 403"), "{devtools}");
        let direct = exchange(guard.port, "GET / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert!(direct.starts_with("HTTP/1.1 400"), "{direct}");
    }
}
