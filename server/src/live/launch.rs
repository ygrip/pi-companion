//! Find and run the browser that is already installed on this computer.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
};
use uuid::Uuid;

const START_TIMEOUT: Duration = Duration::from_secs(20);
/// Absolute path of a Chromium-based browser, or `off` to never start one.
const OVERRIDE: &str = "PI_COMPANION_BROWSER";

#[cfg(target_os = "macos")]
const APPLICATIONS: [&str; 5] = [
    "Google Chrome.app/Contents/MacOS/Google Chrome",
    "Chromium.app/Contents/MacOS/Chromium",
    "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "Brave Browser.app/Contents/MacOS/Brave Browser",
    "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
];
#[cfg(windows)]
const APPLICATIONS: [&str; 4] = [
    r"Google\Chrome\Application\chrome.exe",
    r"Microsoft\Edge\Application\msedge.exe",
    r"BraveSoftware\Brave-Browser\Application\brave.exe",
    r"Chromium\Application\chrome.exe",
];
#[cfg(not(any(target_os = "macos", windows)))]
const COMMANDS: [&str; 7] = [
    "google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable", "brave-browser",
];

#[cfg(target_os = "macos")]
fn candidates() -> Vec<PathBuf> {
    let mut folders = vec![PathBuf::from("/Applications")];
    folders.extend(std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Applications")));
    APPLICATIONS.iter().flat_map(|name| folders.iter().map(move |folder| folder.join(name))).collect()
}

#[cfg(windows)]
fn candidates() -> Vec<PathBuf> {
    let folders: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"].iter().filter_map(std::env::var_os).map(PathBuf::from).collect();
    APPLICATIONS.iter().flat_map(|name| folders.iter().map(move |folder| folder.join(name))).collect()
}

#[cfg(not(any(target_os = "macos", windows)))]
fn candidates() -> Vec<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let folders: Vec<PathBuf> = std::env::split_paths(&path).filter(|folder| folder.is_absolute()).collect();
    COMMANDS.iter().flat_map(|name| folders.iter().map(move |folder| folder.join(name))).collect()
}

fn chosen(preference: Option<&str>, candidates: Vec<PathBuf>) -> Option<PathBuf> {
    match preference.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) if value.eq_ignore_ascii_case("off") => None,
        Some(value) => Some(PathBuf::from(value)).filter(|path| path.is_absolute() && path.is_file()),
        None => candidates.into_iter().find(|path| path.is_file()),
    }
}

/// Chromium cannot sandbox pages as root. Root in a container may accept that explicitly.
const NO_SANDBOX: &str = "PI_COMPANION_BROWSER_NO_SANDBOX";

#[cfg(unix)]
fn is_root() -> bool {
    unsafe { libc::geteuid() == 0 }
}

#[cfg(not(unix))]
fn is_root() -> bool {
    false
}

fn may_run(root: bool, accepted: Option<&str>) -> bool {
    !root || accepted == Some("1")
}

pub fn find_browser() -> Option<PathBuf> {
    if !may_run(is_root(), std::env::var(NO_SANDBOX).ok().as_deref()) {
        return None;
    }
    chosen(std::env::var(OVERRIDE).ok().as_deref(), candidates())
}

/// A headless browser with an empty profile of its own. It never sees the person's own browser
/// profile, and its profile is deleted when the view closes.
pub struct Browser {
    child: Child,
    profile: PathBuf,
    pub devtools_url: String,
}

fn arguments(profile: &Path, proxy_port: u16) -> Vec<String> {
    let mut arguments: Vec<String> = [
        "--headless=new", "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
        "--disable-background-networking", "--disable-component-update", "--disable-default-apps",
        "--disable-extensions", "--disable-sync", "--disable-quic", "--metrics-recording-only",
        "--mute-audio", "--password-store=basic", "--use-mock-keychain",
        // Everything goes through the guard proxy, loopback included, and nothing goes around it.
        "--proxy-bypass-list=<-loopback>",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ].into_iter().map(String::from).collect();
    arguments.push(format!("--proxy-server=http://127.0.0.1:{proxy_port}"));
    arguments.push(format!("--user-data-dir={}", profile.display()));
    if is_root() {
        arguments.push("--no-sandbox".into());
    }
    arguments.push("about:blank".into());
    arguments
}

impl Browser {
    pub async fn launch(program: &Path, proxy_port: u16) -> Result<Self, String> {
        let failed = |detail: &str| format!("The browser on the computer running Pi could not start. {detail}");
        let profile = std::env::temp_dir().join(format!("pi-companion-view-{}", Uuid::new_v4().simple()));
        tokio::fs::create_dir(&profile).await.map_err(|error| failed(&error.to_string()))?;
        crate::set_private_dir_permissions(&profile).await;
        let mut command = Command::new(program);
        command.args(arguments(&profile, proxy_port)).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        let child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                let _ = tokio::fs::remove_dir_all(&profile).await;
                return Err(failed(&error.to_string()));
            }
        };
        PROFILES.fetch_add(1, Ordering::SeqCst);
        let mut browser = Self { child, profile, devtools_url: String::new() };
        let url = match browser.child.stderr.take() {
            Some(stderr) => tokio::time::timeout(START_TIMEOUT, devtools_url(stderr)).await.ok().flatten(),
            None => None,
        };
        let Some(url) = url else {
            browser.close().await;
            return Err(failed("It did not become ready in time."));
        };
        browser.devtools_url = url;
        Ok(browser)
    }

    pub fn devtools_port(&self) -> Option<u16> {
        self.devtools_url.strip_prefix("ws://")?.split('/').next()?.rsplit(':').next()?.parse().ok()
    }

    /// Chromium starts helper processes; end them with it.
    fn kill(&mut self) {
        #[cfg(unix)]
        if let Some(id) = self.child.id() {
            unsafe { libc::killpg(id as i32, libc::SIGKILL) };
        }
        let _ = self.child.start_kill();
    }

    pub async fn close(mut self) {
        self.kill();
        let _ = tokio::time::timeout(Duration::from_secs(5), self.child.wait()).await;
        for _ in 0..5 {
            if tokio::fs::remove_dir_all(&self.profile).await.is_ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }
}

/// Profiles on disk. They can hold sign-ins, so the daemon does not exit before they are deleted.
static PROFILES: AtomicUsize = AtomicUsize::new(0);

pub async fn profiles_deleted() {
    let deleted = async {
        while PROFILES.load(Ordering::SeqCst) > 0 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(4), deleted).await;
}

impl Drop for Browser {
    fn drop(&mut self) {
        self.kill();
        if !self.profile.exists() {
            PROFILES.fetch_sub(1, Ordering::SeqCst);
            return;
        }
        // Ended without `close`, for example because the link was revoked. Its processes are only now
        // exiting, so wait for them away from the async runtime.
        let profile = self.profile.clone();
        std::thread::spawn(move || {
            for _ in 0..15 {
                std::thread::sleep(Duration::from_millis(200));
                if std::fs::remove_dir_all(&profile).is_ok() || !profile.exists() {
                    break;
                }
            }
            PROFILES.fetch_sub(1, Ordering::SeqCst);
        });
    }
}

/// The address Chromium prints once it accepts connections. Its later output is read and dropped,
/// so a full pipe never blocks it.
async fn devtools_url(stderr: tokio::process::ChildStderr) -> Option<String> {
    let mut lines = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Some(url) = line.trim().strip_prefix("DevTools listening on ") else { continue };
        let url = url.to_string();
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
        return url.starts_with("ws://127.0.0.1:").then_some(url);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_browser_setting_is_an_absolute_file_or_off() {
        let program = std::env::current_exe().unwrap();
        let found = || vec![PathBuf::from("/missing/chrome"), program.clone()];
        assert_eq!(chosen(None, found()), Some(program.clone()));
        assert_eq!(chosen(Some(" "), found()), Some(program.clone()));
        assert_eq!(chosen(Some("off"), found()), None);
        assert_eq!(chosen(Some("chrome"), found()), None, "a bare name is never looked up in the working directory");
        assert_eq!(chosen(Some(program.to_str().unwrap()), vec![]), Some(program));
    }

    #[test]
    fn root_must_accept_a_browser_without_a_sandbox() {
        assert!(may_run(false, None));
        assert!(!may_run(true, None) && !may_run(true, Some("")));
        assert!(may_run(true, Some("1")));
    }

    #[test]
    fn every_request_is_sent_through_the_guard_proxy() {
        let arguments = arguments(Path::new("/tmp/profile"), 4567);
        assert!(arguments.contains(&"--proxy-server=http://127.0.0.1:4567".to_string()));
        assert!(arguments.contains(&"--proxy-bypass-list=<-loopback>".to_string()));
        assert!(arguments.contains(&"--user-data-dir=/tmp/profile".to_string()));
    }
}
