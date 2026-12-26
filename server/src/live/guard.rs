//! The only way out for the browser of a live view.
//!
//! A page opened in a real browser can navigate, frame or connect anywhere. Companion's console has
//! no credentials, so a live view must never reach it, not even through a redirect, a frame, a
//! popup or a WebSocket. Checking URLs in the browser would miss some of those; a proxy sees them
//! all. It connects to this computer (except Companion and the control ports of live views) and to
//! public addresses, and refuses other machines on the local network.
//!
//! The person confirmed one local server. Its page may use other local servers the way it would in
//! any browser (an API on another port), but only a server the agent mentioned opens as a page.

use std::{
    convert::Infallible,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket},
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use axum::{
    body::Body,
    http::{HeaderValue, Method, Request, Response, StatusCode, Uri, header, uri::Authority},
};
use futures_util::future::BoxFuture;
use hyper::{body::Incoming, service::service_fn, upgrade::Upgraded};
use hyper_util::rt::TokioIo;
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::{TcpListener, TcpStream}, task::JoinHandle};

const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

/// Whether the agent mentioned a server on this local port.
pub type Mentioned = Arc<dyn Fn(u16) -> BoxFuture<'static, bool> + Send + Sync>;

/// Guard and browser control ports of every open view, so that a page cannot reach another view.
static VIEW_PORTS: Mutex<Vec<u16>> = Mutex::new(Vec::new());

fn view_ports() -> std::sync::MutexGuard<'static, Vec<u16>> {
    VIEW_PORTS.lock().unwrap_or_else(PoisonError::into_inner)
}

pub struct Guard {
    pub port: u16,
    ports: Vec<u16>,
    accept: JoinHandle<()>,
}

struct Policy {
    companion_ports: Vec<u16>,
    /// The server the person confirmed.
    linked_port: u16,
    mentioned: Mentioned,
}

#[derive(Debug, PartialEq)]
enum Refusal {
    NotAllowed,
    /// A local server that nobody linked to, opened as a page.
    NotLinked,
    Unreachable,
}

fn is_local(ip: IpAddr) -> bool {
    let ip = ip.to_canonical();
    ip.is_loopback() || ip.is_unspecified()
}

/// Names that mean this computer to a browser. It also tells such servers what a request is for.
fn is_local_name(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    host == "localhost" || host.ends_with(".localhost") || host.parse::<IpAddr>().is_ok_and(is_local)
}

/// The /56 a site commonly gets from its provider: neighbours there have public addresses too.
fn site(ip: Ipv6Addr) -> u128 {
    ip.to_bits() >> 72
}

/// Whether a public address belongs to the network this computer is in. Its real size is not known
/// here, so IPv4 compares the /24 that a computer with a public address usually shares.
fn is_own_network(own: IpAddr, target: IpAddr) -> bool {
    match (own, target) {
        (IpAddr::V6(own), IpAddr::V6(target)) => site(own) == site(target),
        (IpAddr::V4(own), IpAddr::V4(target)) => own.to_bits() >> 8 == target.to_bits() >> 8,
        _ => false,
    }
}

/// The address this computer would use to reach another one. Nothing is sent.
fn own_address(target: SocketAddr) -> Option<IpAddr> {
    let any: IpAddr = if target.is_ipv4() { Ipv4Addr::UNSPECIFIED.into() } else { Ipv6Addr::UNSPECIFIED.into() };
    let socket = UdpSocket::bind((any, 0)).ok()?;
    socket.connect(target).ok()?;
    Some(socket.local_addr().ok()?.ip())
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
        if self.companion_ports.contains(&port) || view_ports().contains(&port) {
            return false;
        }
        is_local(address.ip()) || is_public(address.ip().to_canonical())
    }

    async fn is_linked(&self, port: u16) -> bool {
        port == self.linked_port || (self.mentioned)(port).await
    }

    /// Connect to an address that was checked after name lookup, so a name cannot hide where it leads.
    async fn dial(&self, authority: &Authority, default_port: u16) -> Result<TcpStream, Refusal> {
        let host = authority.host().trim_start_matches('[').trim_end_matches(']');
        let port = authority.port_u16().unwrap_or(default_port);
        let found = tokio::time::timeout(DIAL_TIMEOUT, tokio::net::lookup_host((host, port))).await;
        let addresses: Vec<SocketAddr> = found.map_err(|_| Refusal::Unreachable)?.map_err(|_| Refusal::Unreachable)?.collect();
        let mut allowed: Vec<SocketAddr> = addresses.into_iter().filter(|address| self.allows(*address)).collect();
        // A name on the internet that leads here is not how anyone writes a local server.
        if !is_local_name(host) && port != self.linked_port {
            allowed.retain(|address| !is_local(address.ip()));
        }
        if allowed.is_empty() {
            return Err(Refusal::NotAllowed);
        }
        let mut routed = false;
        allowed.retain(|address| is_local(address.ip()) || own_address(*address).is_some_and(|own| {
            routed = true;
            !is_own_network(own, address.ip())
        }));
        if allowed.is_empty() {
            return Err(if routed { Refusal::NotAllowed } else { Refusal::Unreachable });
        }
        match tokio::time::timeout(DIAL_TIMEOUT, TcpStream::connect(allowed.as_slice())).await {
            Ok(Ok(stream)) => Ok(stream),
            _ => Err(Refusal::Unreachable),
        }
    }
}

impl Guard {
    pub async fn start(companion_ports: Vec<u16>, linked_port: u16, mentioned: Mentioned) -> std::io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        view_ports().push(port);
        let accept = tokio::spawn(serve(listener, Arc::new(Policy { companion_ports, linked_port, mentioned })));
        Ok(Self { port, ports: vec![port], accept })
    }

    /// Refuse the control port of this view's browser, in every view.
    pub fn refuse_devtools(&mut self, port: u16) {
        view_ports().push(port);
        self.ports.push(port);
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        self.accept.abort();
        let mut open = view_ports();
        for port in &self.ports {
            if let Some(position) = open.iter().position(|held| held == port) {
                open.swap_remove(position);
            }
        }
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
        Refusal::NotLinked => refusal(StatusCode::FORBIDDEN, format!("Pi has not mentioned {authority} in this session. Ask Pi for a link to open it.")),
        Refusal::Unreachable => refusal(StatusCode::BAD_GATEWAY, format!("Could not reach {authority}. Is the server still running?")),
    }
}

/// Whether a request opens a page or frame. Browsers say so to local servers, and pages cannot
/// change it, so a request that does not say counts as one.
fn opens_page(request: &Request<Incoming>) -> bool {
    request.headers().get("sec-fetch-mode").is_none_or(|mode| mode == "navigate")
}

const TLS_HANDSHAKE: u8 = 0x16;

/// Copy a tunnel both ways. Through one to a local server nobody linked to, only plain WebSockets
/// pass: what an encrypted connection opens cannot be seen.
async fn tunnel(browser: Upgraded, mut server: TcpStream, linked: bool) -> std::io::Result<()> {
    let mut browser = TokioIo::new(browser);
    if !linked {
        let first = browser.read_u8().await?;
        if first == TLS_HANDSHAKE {
            return Ok(());
        }
        server.write_u8(first).await?;
    }
    tokio::io::copy_bidirectional(&mut browser, &mut server).await.map(|_| ())
}

async fn answer(policy: Arc<Policy>, mut request: Request<Incoming>) -> Result<Response<Body>, Infallible> {
    let Some(authority) = request.uri().authority().cloned() else {
        return Ok(refusal(StatusCode::BAD_REQUEST, "This address only serves Pi Companion's live view.".into()));
    };
    if request.method() == Method::CONNECT {
        let server = match policy.dial(&authority, 443).await {
            Ok(stream) => stream,
            Err(refused) => return Ok(explain(refused, authority.as_str())),
        };
        let linked = match server.peer_addr() {
            Ok(peer) => !is_local(peer.ip()) || policy.is_linked(peer.port()).await,
            Err(_) => return Ok(explain(Refusal::Unreachable, authority.as_str())),
        };
        let upgrade = hyper::upgrade::on(&mut request);
        tokio::spawn(async move {
            let Ok(browser) = upgrade.await else { return };
            let _ = tunnel(browser, server, linked).await;
        });
        return Ok(Response::new(Body::empty()));
    }
    let server = match policy.dial(&authority, 80).await {
        Ok(stream) => stream,
        Err(refused) => return Ok(explain(refused, authority.as_str())),
    };
    if opens_page(&request) && is_local_name(authority.host().trim_start_matches('[').trim_end_matches(']')) && !policy.is_linked(authority.port_u16().unwrap_or(80)).await {
        return Ok(explain(Refusal::NotLinked, authority.as_str()));
    }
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

    /// The agent mentioned these local ports.
    fn mentioning(ports: Vec<u16>) -> Mentioned {
        Arc::new(move |port| Box::pin(std::future::ready(ports.contains(&port))))
    }

    #[test]
    fn only_this_computer_and_public_addresses_are_reachable() {
        let policy = Policy { companion_ports: vec![43141], linked_port: 3000, mentioned: mentioning(vec![]) };
        for allowed in ["127.0.0.1:3000", "[::1]:5173", "0.0.0.0:8080", "[::ffff:127.0.0.1]:3000", "93.184.215.14:443", "[2606:4700::1]:443"] {
            assert!(policy.allows(allowed.parse().unwrap()), "{allowed}");
        }
        for refused in [
            "127.0.0.1:43141", "[::1]:43141", "[::ffff:127.0.0.1]:43141", "192.168.1.5:43141",
            "192.168.1.1:80", "10.0.0.8:80", "172.16.0.1:80", "169.254.169.254:80", "100.64.0.1:80", "224.0.0.1:80", "255.255.255.255:80",
            "[fe80::1]:80", "[fd00::1]:80", "[::ffff:192.168.1.1]:80", "[2002:c0a8:0101::1]:80", "[ff02::1]:80",
        ] {
            assert!(!policy.allows(refused.parse().unwrap()), "{refused}");
        }
    }

    #[test]
    fn public_addresses_of_the_own_network_are_not_the_internet() {
        let own_network = |own: &str, target: &str| is_own_network(own.parse().unwrap(), target.parse().unwrap());
        assert!(own_network("2001:db8:1:2::5", "2001:db8:1:2::1"), "a neighbour");
        assert!(own_network("2001:db8:1:2::5", "2001:db8:1:7::1"), "another room of the same site");
        assert!(!own_network("2001:db8:1:2::5", "2606:4700::1"));
        assert!(own_network("93.184.215.14", "93.184.215.14"), "this computer by its public address");
        assert!(own_network("93.184.215.14", "93.184.215.77"), "a neighbour with a public address");
        assert!(!own_network("93.184.215.14", "93.184.216.14"));
        assert!(!own_network("192.168.1.5", "93.184.215.14"));
    }

    #[test]
    fn only_local_names_count_as_this_computer() {
        for name in ["localhost", "App.localhost", "127.0.0.1", "::1", "0.0.0.0"] {
            assert!(is_local_name(name), "{name}");
        }
        for name in ["localhost.example.com", "evil.example", "10.0.0.1"] {
            assert!(!is_local_name(name), "{name}");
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
        let mut guard = Guard::start(vec![companion], server, mentioning(vec![])).await.unwrap();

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
        let other = Guard::start(vec![], server, mentioning(vec![])).await.unwrap();
        for port in [server, guard.port] {
            let sibling = exchange(other.port, &format!("GET http://localhost:{port}/json HTTP/1.1\r\nHost: x\r\n\r\n")).await;
            assert!(sibling.starts_with("HTTP/1.1 403"), "a view cannot reach another one: {sibling}");
        }
        let direct = exchange(guard.port, "GET / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert!(direct.starts_with("HTTP/1.1 400"), "{direct}");
    }

    #[tokio::test]
    async fn a_page_uses_other_local_servers_but_opens_only_linked_ones() {
        let (linked, mentioned, other) = (echo_server().await, echo_server().await, echo_server().await);
        let guard = Guard::start(vec![], linked, mentioning(vec![mentioned])).await.unwrap();
        let get = async |port: u16, mode: &str| exchange(guard.port, &format!("GET http://localhost:{port}/ HTTP/1.1\r\nHost: x\r\n{mode}\r\n")).await;
        for port in [linked, mentioned] {
            assert!(get(port, "Sec-Fetch-Mode: navigate\r\n").await.contains("200 OK"));
        }
        assert!(get(other, "Sec-Fetch-Mode: cors\r\n").await.contains("200 OK"), "an API on another port");
        let page = get(other, "Sec-Fetch-Mode: navigate\r\n").await;
        assert!(page.starts_with("HTTP/1.1 403") && page.contains("Ask Pi for a link"), "{page}");
        assert!(get(other, "").await.starts_with("HTTP/1.1 403"), "a request that does not say what it is for");

        let through = async |port: u16, first: &[u8]| {
            let mut stream = TcpStream::connect(("127.0.0.1", guard.port)).await.unwrap();
            stream.write_all(format!("CONNECT localhost:{port} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
            let mut answer = vec![0; 1024];
            let read = stream.read(&mut answer).await.unwrap();
            assert!(answer[..read].starts_with(b"HTTP/1.1 200"));
            stream.write_all(first).await.unwrap();
            let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut answer)).await.unwrap();
            read.unwrap_or(0) > 0
        };
        assert!(through(other, b"GET /socket HTTP/1.1\r\n\r\n").await, "a WebSocket");
        assert!(!through(other, b"\x16\x03\x01").await, "an encrypted page nobody linked to");
        assert!(through(mentioned, b"\x16\x03\x01").await);
    }
}
