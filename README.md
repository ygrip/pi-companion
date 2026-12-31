# Pi Companion

Lightweight, local-first remote control for Pi sessions.

**Guide:** [Pi Companion: remote control for Pi from your phone](https://readynaz.com/blog/post/pi-companion-remote-control-for-pi/) — setup, paired devices, and local-first architecture. [Automations guide](https://readynaz.com/blog/post/pi-companion-automations/).

[![Watch the Pi Companion walkthrough (2 min)](docs/pi-companion-promo.webp)](docs/pi-companion-promo.mp4)

**[Watch the 2-minute narrated walkthrough](docs/pi-companion-promo.mp4)**: a real Pi session shared with `/remote-control`, a phone paired from the dashboard, Pi's questions answered from the phone, and an automation created, triggered and reviewed. It is recorded from the actual terminal and UI and composed in code in [`tools/promo-video`](tools/promo-video).

**New in 0.6.0:** a calmer session page. While Pi works, the composer has a **Steer** toggle and a **Stop** button; **Compact session** and **Reload session** run Pi's own operations from the ⋯ menu, next to Changes and Files. Images Pi takes, reads or mentions appear in the conversation and open in a full-screen viewer you can swipe through. A localhost page opens as a **live view**: a browser on the computer running Pi shows it, and you tap, scroll and type from your phone. Background work shows shell output as a terminal and subagent reports as formatted text.

**0.4.0:** the companion is now a bridge to the computer running Pi. Links and inline `code` the agent writes can open **localhost servers** (`http://localhost:3000`) in a sandboxed frame relayed by the daemon, and **files** the agent mentions (paths, `file://` links) can be fetched, previewed or downloaded on the device. Every open or fetch asks first; files are limited to the session's working directory and its Companion temp folders; files that look like credentials are skipped (best effort). Turn the whole bridge off in **Settings → Bridge**. See [Companion bridge](#companion-bridge).

**0.3.14:** Pi 1.4.0 compatibility hardening keeps sessions active through startup and automatic retries, safely queues remote prompts during busy runs, and prevents cancelled or truncated automation responses from being reported as successful. Regression coverage now includes overlapping relayed dialogs. Development checks use Pi 1.4.0. Revamped automation details distinguish manual runs from active/paused schedules and explain failure handling. Agent links and shared reports offer opt-in sandboxed previews without a host-browser controller or URL proxy.

**0.3.13:** Changes is scoped to session-recorded edits and applied Pi Jar subagent files, with compact mobile review controls. The session menu contains background work with elapsed timers and a scrollable Tasks popup for Pi Jar and compatible extensions. Claymorphism error pages provide safe recovery actions and explain failed page downloads.

**0.3.12:** Browse Changes one file at a time with a file picker and previous/next controls; the complete file inventory remains visible even when previews are limited. Automations support IANA timezone selection, daylight-saving changes, and the next scheduled run. Pair devices from the terminal with `npm run --silent pair`. Settings accumulates weekly observed tokens and estimated cost across retained sessions while keeping account-limit snapshots separate.

**0.3.11:** Changes includes worktree selection, branch and file counts, and new-file previews. Provider usage snapshots survive closed and archived sessions and daemon restarts, with accurate quota labels. Clay background-work badges open shell/subagent lists, and automation phases open scrollable flowcharts with failure and retry paths.

**0.3.10:** Shell output uses one collapsed full-output section without a duplicate preview, with larger expand/collapse controls. Sessions show compact counts of reported running background shells and active subagents.

**0.3.9:** Model-written session titles are saved in the session file (keyed by a hash of the prompt, not the prompt itself), so resuming or reloading a session shows the same title without asking the model again.

**0.3.8:** The session feed is easier to scan: shell calls show a one-line, human summary ("Check git status, Run tests +1 more") instead of the raw script, while output stays intact. Agent thinking renders as Markdown with a live animated state and "Thought for Ns" once done. Unnamed sessions get a short title that summarises the first prompt, inferred by the session's own model while shared, with an instant local fallback.

When a session is shared, Companion can read the selected OpenAI Codex or Anthropic OAuth account’s subscription quota through Pi. **Settings → Usage → Refresh provider quota** requests a fresh snapshot from the chosen live session, with a cooldown and backoff. It does not ask the model or update the snapshot age on failure. Credentials are never sent to the browser or stored by the daemon. API-key accounts and unsupported providers have no built-in subscription lookup; extensions can still publish the neutral telemetry contract. Provider rate-limit, quota and authentication failures are shown in the activity feed with safe remediation guidance rather than raw provider payloads.

Filename search is case-insensitive. New browser uploads are marked **You**; local agent uploads can declare **Agent** by posting to `/api/sessions/{session_id}/files?source=agent`. This query is honored only on the local admin endpoint; remote uploads always remain user uploads. Older files without provenance show **Unknown**. Source badges describe upload provenance, not file-content authorship.

**New in 0.3.2:** responsive automation and run-history tables, rounded status chips, matching clay-icon headers, and a single-column automation workspace with full-width mobile controls. **Edit automation** scrolls to and focuses the inline editor. Pull to refresh Overview, Sessions, or Automations with a gesture. Camera-policy guidance now explains HTTPS proxy configuration. Existing rich results, staged job editing, optional retries, and answers-only automation sessions are retained. See [automations](docs/automations.md).

Pi Companion is deliberately not another agent runtime. Pi owns execution and conversation state. A single Rust daemon owns session discovery, pairing, temporary file exchange, browser fan-out, and the embedded web UI.

The UI is a static SvelteKit application. There is no Node runtime in production and no Tauri shell. Rust embeds the generated frontend into the daemon binary.

![Pi Companion overview, dark theme](docs/dashboard.webp)

<p>
  <img src="docs/session-light.webp" alt="Session detail, light theme" width="68%" />
  <img src="docs/mobile.webp" alt="Session detail on a phone" width="28%" />
</p>

Screenshots use demo sessions, not private conversation data, and are regenerated with `node tools/screenshots.mjs` (see [Running locally from source](#running-locally-from-source)). See the [session menu](docs/session-menu.webp), [desktop session rows](docs/session-list-desktop.webp) and [mobile session list](docs/session-list.webp), plus [attachment previews](docs/attachments.webp), [Changes on a computer](docs/changes-desktop.webp) and [one changed file](docs/changes-detail.webp), [file-grouped changes](docs/changes.webp) and [connection recovery](docs/connection-error.webp). Explore the new [automation list](docs/automations.webp), [summary](docs/automation-detail.webp), [run history](docs/automation-history.webp), [job editor](docs/automation-editor.webp), and [rich results](docs/automation-result.webp).

## Install

    pi install npm:@yunazgr/pi-companion

or straight from git:

    pi install git:github.com/ygrip/pi-companion

Then start Pi as usual. When the extension loads, it checks the local daemon and starts it if needed, downloading the matching sha256-verified release into `~/.pi/agent/pi-companion/bin/<version>/`. Daemon startup does **not** share your session.

Use `/remote-control` in any session to toggle sharing; `/remote-control on` and `/remote-control off` are explicit alternatives. No `/companion` prerequisite. `/companion` and `/companion off` remain compatibility aliases.

You do **not** need to run `pi-companion-server` manually for a normal npm install. Manual daemon startup is mainly for local development, debugging, or when `PI_COMPANION_AUTOSTART=0` is set.

## Architecture

    local browser :43721
            |
            v
    +---------------------------+
    | pi-companion-server       |
    | single Rust daemon        |
    |                           |
    | live session registry     |
    | pairing/device registry   |
    | per-session temp sandbox  |
    +-------------+-------------+
                  |
          localhost WebSocket
        +---------+---------+
        v                   v
    Pi session A        Pi session B
    extension           extension

    paired phone
         |
      HTTPS/WSS
         |
    tunnel / reverse proxy
         |
         v
    remote surface :43722
         |
         +---- same daemon

The local administration surface and paired-device surface are separate listeners. If you expose Pi Companion through a tunnel, target only port 43722. Never expose port 43721.

## Install the web app on your phone

Open the daemon’s **HTTPS device URL** and pair the phone first. On Android/Chromium, choose **Install app** (or **Add to Home screen**) in the browser menu. On iPhone/iPad, open Safari and choose **Share → Add to Home Screen**; enable **Open as Web App** if offered. Installation does not grant additional session permissions.

Service workers require HTTPS; `http://localhost` is permitted for desktop development, but ordinary LAN HTTP addresses are not. An insecure-origin banner explains this in the UI. Install prompts vary by browser and may not appear inside in-app browsers.

After an online visit, the public app shell and visited immutable assets are cached. This is not an offline agent: sending, live activity, pairing, uploads and changes require the daemon connection. No credentials, API responses or session files are stored in the service-worker cache. Reopen online after an update to load the new build.

## How the daemon runs

For a normal install:

    pi install npm:@yunazgr/pi-companion

Start Pi normally; daemon availability is automatic. Sessions stay private until `/remote-control` enables sharing. Updating the package and reloading Pi upgrades the daemon to the matching release; older Pi processes do not downgrade a newer daemon.

The lifecycle is:

1. Extension startup probes the daemon and repeats the check every 30 seconds while Pi is open, without publishing this session.
2. A process-owned startup lock serializes concurrent sessions, including long downloads. The daemon also refuses duplicate port binds.
3. Resolve/download and version-check the replacement **before** stopping the existing daemon. Missing releases or invalid binaries leave the old daemon untouched; there is no latest-release fallback.
4. When starting a managed daemon, register one per-user background service: macOS `launchd`, Linux `systemd --user`, or Windows Task Scheduler. Its supervisor restarts the daemon after crashes and reads the updated binary configuration after upgrades.
5. If service registration is unavailable (for example no Linux user systemd or insufficient Windows permissions), warn and start a detached daemon instead. Extension-load and periodic checks remain the fallback.
6. `/remote-control` toggles only the current session. Session switches reset sharing; turning sharing off never shuts down the daemon.
7. Upgrades close sockets so browsers and opted-in Pi sessions reconnect. Active automation runs are stopped during daemon shutdown; the in-memory feed and temporary-file registry do not survive daemon replacement.

Services run with your user privileges, not administrator/root privileges. Login/logout behavior depends on the OS: Linux may need user lingering for logout persistence, and Windows scheduling may be restricted by policy. A pre-existing same-version manual daemon is reused without takeover; service registration happens when Companion needs to start or upgrade it. Package installation alone does not execute a downloader—Pi must load the extension once.

The daemon binary is resolved in this order:

| Order | Source |
|---|---|
| 1 | PI_COMPANION_SERVER (explicit path override) |
| 2 | a cargo build inside the package checkout: newest of server/target/release and server/target/debug |
| 3 | cached download: ~/.pi/agent/pi-companion/bin/<version>/ |
| 4 | pi-companion-server on PATH |
| 5 | download of the GitHub release matching the package version, verified against SHA256SUMS, then cached |

To remove background startup, first set `PI_COMPANION_SERVICE=0` for Pi, then disable the per-user service: macOS `launchctl bootout gui/$(id -u)/dev.pi-companion.daemon` and remove `~/Library/LaunchAgents/dev.pi-companion.daemon.plist`; Linux `systemctl --user disable --now pi-companion.service` and remove `~/.config/systemd/user/pi-companion.service`; Windows `schtasks /End /TN "Pi Companion"` then `schtasks /Delete /TN "Pi Companion" /F`. Package removal alone does not uninstall an OS service. The supervisor/configuration lives under the daemon home directory's `service/` folder.

Optional environment variables (none are required):

| Variable | Effect |
|---|---|
| PI_COMPANION_BROWSER | absolute path of the Chromium-based browser for live views, or `off` |
| PI_COMPANION_BROWSER_NO_SANDBOX | `1` allows live views when the daemon runs as root, where the browser has no sandbox (containers) |
| PI_COMPANION_SERVER | use this daemon binary |
| PI_COMPANION_URL | daemon WebSocket URL (default ws://127.0.0.1:43721); autostart only happens for loopback URLs |
| PI_COMPANION_AUTOSTART=0 | disable automatic starts/upgrades and startup monitoring (does not uninstall a previously registered service) |
| PI_COMPANION_SERVICE=0 | use detached startup instead of registering a background service (does not uninstall an existing service) |
| PI_COMPANION_QUOTAS=0 | disable Companion's OAuth subscription-limit requests |
| PI_COMPANION_PUBLIC_URL | daemon-side: public URL embedded in pairing QR codes |
| PI_COMPANION_ALLOWED_ORIGINS | daemon-side: extra comma-separated browser origins accepted besides the loopback addresses and the public URL |
| PI_COMPANION_ADMIN_ADDR, PI_COMPANION_DEVICE_ADDR | daemon-side: loopback listen addresses (default `127.0.0.1:43721` / `127.0.0.1:43722`), for running a second daemon next to the usual one, e.g. for screenshots. The extension still looks for 43721 unless `PI_COMPANION_URL` points elsewhere |

Local admin:

    http://127.0.0.1:43721

Paired-device surface:

    http://127.0.0.1:43722

The remote listener is still loopback-only. Use an authenticated HTTPS tunnel or reverse proxy for access outside the machine.

Set the externally reachable paired-device URL before starting the daemon:

    PI_COMPANION_PUBLIC_URL=https://companion.example.com pi-companion-server

The configured public URL is used to construct pairing invitations and is the browser origin the paired-device surface accepts (see Security boundary).

## Per-session remote control

Inside any Pi session:

    /companion          # enable for this session (and print the dashboard address)
    /companion off      # stop sharing this session
    /remote-control     # toggle sharing on/off

A paired device cannot access sessions that have not explicitly enabled remote control. Turning `/remote-control` off or running `/companion off` closes this session’s daemon channel: it disappears from paired devices and becomes **Ended** on the local dashboard. Pi continues locally; local Pi history is untouched. Sharing does not reconnect itself while disabled. `/remote-control` can enable sharing directly, including on a fresh session; `/companion` can also resume it. Temporary uploads follow the usual disconnected-session cleanup below.

## Remote messages and delivery status

The composer is free as soon as a message is sent. Until Pi takes it, the message stays listed above the composer with its status; one that was rejected, cancelled or not confirmed can be put back into the draft or dismissed. Every message sent from a paired device keeps one ID and shows what is actually known about it:

| Status | Meaning |
| --- | --- |
| Sending to Pi (`dispatched`) | Handed to Pi; nothing has confirmed it yet |
| Queued (`queued`) | Waiting in Pi's native steer or follow-up queue |
| In Pi (`observed`) | Pi started a run with it, took it from the queue, or (slash command) received it. Not a claim that it finished |
| Rejected | Pi or Companion refused it |
| Cancelled | Pi was stopped before using it |
| Not confirmed (`unconfirmed`) | The outcome cannot be known; nothing is resent automatically |

Pi's extension `sendUserMessage` returns nothing and has no queue disposition event, so Companion correlates its own submissions through the `input`, `before_agent_start`, `message_start` and `agent_settled` hooks. Another extension that swallows a message, a prompt that fails before a run starts, or messages restored to the terminal editor therefore end as *Not confirmed* or *Cancelled*. Companion never edits or submits the terminal editor. A stable submission ID and a queue disposition event in Pi's extension API would remove this inference.

## Steering and stopping

While Pi works, the composer has a **Steer** toggle and a **Stop** button. With **Steer** on (the default, as Enter is in Pi's terminal) Pi reads your message during the current turn; off, the message waits until the turn ends. **Stop** ends the current turn, like Escape in the terminal: Pi keeps the conversation, and messages it had not read yet are marked *Cancelled*.

## Reviewing changes

Changes reads the selected Git worktree itself (staged, unstaged, new, deleted and renamed files), so shell, delegate and your own edits are all included. An open file says *Edited by Pi* when this session recorded editing it, which never claims that every line in the file came from the agent. **All** shows every uncommitted change, **By Pi** narrows it to those files, and **Committed** compares the branch with its upstream, or else its default branch, and says so when there is nothing to compare with.

The selected worktree is read first under one deadline; other worktrees that are slow or missing are listed as unavailable. A view that changed while it was being read is marked so.

Credential locations and key files are listed without content, matching the file bridge. Names or changes that merely look secret are withheld until you ask for that one file. This is a safety net, not secret detection.

## Local servers and live pages

Loopback URLs that Pi writes in its replies (a dev server, a `lavish-axi` review) are links. Opening one asks first.

If Chrome, Chromium, Edge or Brave is installed on the computer running Pi, the page then opens as a **live view**: that browser runs headless with an empty profile of its own, sends its picture to your device and does what you do there. The page runs unchanged, so sign-in, storage, workers and absolute addresses work.

- Tap to click, swipe to scroll, hold and move to drag. The keyboard button types; it lights up when a text field has focus. On a computer, use the mouse and keyboard directly.
- Drop-downs and page dialogs open as native sheets. A page that opens in a new tab replaces the current one.
- Switch between phone and desktop size, reload, go back, or edit the address within the same server.
- The camera button attaches a picture of the page to your message, to show Pi what you mean.

Without such a browser, or with **Load on this device instead**, the page loads in a sandboxed frame through the relay, where cookies and storage do not work. Set `PI_COMPANION_BROWSER` to a browser's absolute path to choose one, or to `off` to always use the relay. See [Companion bridge](#companion-bridge) for the limits.

## What the usage numbers cover

The session cost is the sum of every usage record Pi keeps: replies, tool results, compaction and branch summaries, and `usage` records. Provider rows include only records that name their provider; the rest is shown as *Unattributed usage* rather than charged to whichever model is selected now. Title inference is recorded in the originating session on Pi releases that have `appendUsage` (1.11). Pi does not tell extensions whether a request is billed as subscription or pay-as-you-go, so Companion does not claim either. Quota bars are account limits reported by other extensions, not session consumption.

## Questions from Pi

Pi's `companion_ask_user` tool asks one to four questions at once. Each question can offer options with descriptions, allow several choices (`multiSelect`), and accept a free-text "Other" answer; a question without options is free text. The browser shows them in a bottom sheet within thumb reach; "Later" hides it until you tap the waiting-question badge.

Dialogs from other extensions (`ctx.ui.select`, `ctx.ui.confirm`, `ctx.ui.input`) are relayed to the same sheet while the terminal dialog stays open: whichever side answers first wins and the other closes. Question tools that draw their own `ctx.ui.custom` picker can use a native-sheet adapter: pi-jar's `jar_ask` is supported, and a companion answer completes its terminal picker. Standard dialogs work for any extension, not just `jar_ask`. Pending questions are part of the session snapshot, so a browser that connects later still sees them.

Other `ctx.ui.custom` components are mirrored in a terminal-style popup, including custom slash-command screens. ANSI colors and selection highlighting are preserved inside a clay-styled, vertically and horizontally scrollable viewer. Text-size controls and view-scroll buttons make long or wide screens easier to read; separate navigation controls and expandable extra keys operate the original component. The input bar stays available while the popup body scrolls, and unsent text is retained if the connection drops. Enter submits according to the extension's keybindings; Close sends Escape so the component supplies its own cancellation result. Components that ignore Escape may remain open. Local completion closes the companion view, and pending frames survive browser reconnects. Ending sharing stops mirroring without closing the local component.

Custom popups use the local terminal's rendered width (scroll horizontally on narrow screens), not an independently resized terminal. Mouse-only interactions, terminal images, and direct terminal I/O are not mirrored. RPC automation sessions cannot mirror custom terminal components because Pi does not create them in RPC mode. `ctx.ui.editor` remains terminal-only.

## Refreshing your workspace

On Overview, Sessions, and Automations, pull down from the top of the page and release when prompted to refresh current data without reloading the app. Gestures inside inputs and nested scrollable lists are left alone. Settings does not use pull-to-refresh.

The Sessions, Devices, and Settings pages now share the automation page’s clay-icon header style. See [device management](docs/devices.webp), [settings](docs/settings.webp), and [mobile settings](docs/settings-mobile.webp).

## Notifications, camera and catching up

Settings → **Notifications and camera** (on every device, not just the console) asks the browser for both permissions from a tap, as browsers require, and shows whether each is allowed, blocked or unavailable. Overview also offers a one-time "Turn on notifications" banner.

With notifications on, the device gets a system notification (through the service worker, so it works for installed apps and Android) when Pi asks a question, finishes a turn or a session ends. Tapping it opens that session. Nothing is sent while you are already looking at that session. iPhone and iPad only allow web notifications from an app added to the Home Screen. The camera is used only for the pairing QR scanner. Camera access requires HTTPS or localhost; plain HTTP LAN/phone links cannot prompt. After upgrading, restart the daemon and reload the app to refresh cached camera policies. Settings distinguishes browser denial, page/proxy policy blocks and transient camera errors, with retry or manual-code pairing guidance.

Activity no longer lives only in the open tab. The daemon keeps a bounded, in-memory log of each session's recent feed (streamed text is merged, up to 800 entries) at `GET /api/sessions/{id}/activity` on both surfaces (paired devices: shared sessions only). The UI rebuilds the feed from it when a session opens and after every reconnect or resync, so a phone that slept, dropped its connection or was closed catches up without sending a new message. Prompts, steers and answers from any device are added to that log too. The log is cleared when the daemon restarts or the session is archived.

Attaching files uses plain HTTP, so it keeps working while the live socket is reconnecting (common right after a phone's file picker closes); only a deliberate disconnect or revoked access blocks it.

## Pairing and devices

For a terminal-only host, run `npm run --silent pair` from the Companion package directory (daemon must already be running). It prints a unique single-use pairing code, a pairing link, and the expiry time without opening a browser. Open the link on the device, or enter the code on its Pair page. Treat the printed invitation as a secret; it uses the same expiry, revocation, and device permissions as browser-created invitations. `PI_COMPANION_URL` may override the local admin address; remote admin targets are refused.

Pairing is daemon-wide rather than session-specific. Everything lives on the **Devices** page of the local console (port 43721):

1. Choose **Pair a device**. The daemon creates a single-use invitation (5 minutes by default, configurable in Settings) and shows it as a QR code, a copyable link and a short code (`XXXX-XXXX`).
2. On the phone, open the paired-device address. An unpaired device gets a connect screen: scan the QR code with the in-app camera (HTTPS required), use the phone's camera app to open the invitation link, or type the short code shown beside the QR, then give the device a name. Pi Companion explains why camera access is needed before triggering the browser permission prompt.
3. The daemon issues a long random credential and stores only its SHA-256 hash.

Typed codes are short, so wrong ones are counted: after ten misses within ten minutes every open invitation is withdrawn and code entry is refused (HTTP 429) until the window passes.

Each paired device shows a live **Connected** / **Disconnected** status (with the number of open tabs), when it was last seen and when it was paired. From the console you can:

- **Disconnect**: end the device's live connections (WebSocket close code 4001). It stays paired and can reconnect when its user chooses.
- **Revoke**: delete its credential and drop its connections (close code 4003). The device clears its stored credential and must scan a new code.

Paired devices (name, browser user agent, pairing and last-seen times, credential hash) and settings survive daemon restarts. They are stored in `~/.pi/agent/pi-companion/state.json`, created with mode 0600 inside a 0700 directory and replaced atomically; a looser mode found on startup is tightened. Override the directory with `PI_COMPANION_HOME`.

A phone pairs once with the daemon. Individual Pi sessions opt in using `/remote-control`. This choice is saved in Pi session history: resuming that same session restores sharing unless you used `/remote-control off`. New sessions and forks do not inherit another session's opt-in. After upgrading from 0.3.6 or earlier, enable sharing once to save this choice; older versions did not record it.

Network loss and daemon restarts reconnect automatically with bounded backoff. Heartbeats detect silent connections, and returning to the foreground or restoring network access retries immediately. Pairing credentials and unsent drafts survive outages; session snapshots, pending questions, and previously loaded upload lists refresh on reconnect. Recent activity is replayed from the daemon’s bounded log, but prompts/answers are never automatically resent. A deliberate **Disconnect** waits for the device’s explicit retry; **Revoke** removes access and requires pairing again.

## Session metadata and usage

Shared session title, model, effort and working directory refresh on Pi events and once per second while sharing, including while idle. Session detail shows context-window usage and estimated session cost. Native Pi context and recorded usage costs take precedence; independent extension reports fill unavailable fields. Missing usage is shown as unavailable, not zero.

### Native slash commands

Use the composer’s **/** button to discover native Pi controls, installed extension commands, prompt templates, and skills. A supported slash command is highlighted in the composer and transcript. Plan mode calls the installed `/plan` command; if none is registered, Companion explains that instead of sending the command as ordinary chat.

In a connected, idle session, choose **Compact session** from the three-dot menu or enter `/compact [instructions]`. Pi runs its own compaction to summarize earlier context; the operation is reported in Activity. **Reload session** (or `/reload`) reloads extensions, skills, prompts and settings, as `/reload` does in the terminal; the session stays in the dashboard and shows as reconnecting for a moment. Reloading runs the registered `/companion-reload` command, because Pi only lets a command reload. `/name <name>` and `/session` also use native Pi session controls.

Use `/model` or **Change model** in the session menu to choose from the models available to Pi. `/model provider/model-id` selects a model directly. Pi must be connected and idle; the switch applies to that session.

Message drafts stay in the composer until Pi acknowledges the prompt. A command can be dispatched before it finishes; check Activity for its result. If delivery is uncertain, Companion keeps the draft and does not resend it automatically.

**Settings → Usage** is available on the console and paired devices. It displays the latest snapshot per provider: weekly usage, 5-hour usage when reported, reset times, source and snapshot age. Quota snapshots are not added across sessions or accounts. Those limits are extension-reported, not billing totals or locally inferred quotas. Companion additionally accumulates observed token consumption and estimated cost by provider across retained sessions for the current week (Monday 00:00 UTC). The daemon persists per-session counters and adds only new consumption, avoiding duplicate counts on reconnect or restart; live updates refresh Settings without reloading. The initial saved report includes the session’s known totals, and retention is bounded to 500 sessions, so these estimates are not a complete account-wide bill. Quota freshness and consumption timestamps remain independent. When no quota adapter is installed, 5-hour and weekly quotas still show as unavailable rather than fabricated percentages.

Extensions can publish a provider-neutral event without importing Companion:

```ts
pi.events.emit("companion:telemetry", {
  source: "my-usage-extension", // distinguish independent producers
  // sessionId: ctx.sessionManager.getSessionId(), // optional session guard
  context: { tokens: 24000, window: 200000, percent: 12 },
  cost: { amount: 0.25, currency: "USD" },
  providers: [{
    provider: "openai-codex", updatedAt: new Date().toISOString(),
    weekly: { usedPercent: 35, resetsAt: "2026-10-12T00:00:00Z" },
    fiveHour: { usedPercent: 20 } // omit windows the provider doesn't supply
  }]
});
```

Publish complete snapshots per provider; session context and cost may be supplied independently by different extensions. Companion also accepts `usage:update`, `session:usage` and `provider:usage` with this shape. On opt-in and every 30 seconds it emits `companion:telemetry:request` with the Pi `sessionId` and `companionSessionId`, allowing adapters to respond with their cached snapshots. This extension event contract does not carry credentials. Companion’s built-in host-only OAuth quota lookup is separate; other providers can publish through a compatible adapter.

As a legacy fallback, `ctx.ui.setStatus` reports with explicit `ctx 12%` / `context 12%` and `cost: $0.25` (or cost/usage/footer keys containing `$0.25`) are recognized. Quota status lines must identify `provider=…` and label `7d`/`weekly` and `5h`/`5-hour` percentages (`used`, `left`, or `remaining`). Unlabelled percentages mean used. Status rendering is preserved. Invalid reports are ignored; extension context/cost expires after five minutes without a fresh reading. Context estimates are also invalidated on model changes, compaction and tree navigation; quota snapshots retain their original timestamps and visibly age.

## Settings

The **Settings → General** page provides appearance and device permissions on every device; daemon configuration is local-console-only:

| Setting | Default | Notes |
|---|---|---|
| Theme | System | Light, dark or follow the OS. Stored per browser. |
| Public address | empty | The tunnel / reverse-proxy URL embedded in pairing codes. `PI_COMPANION_PUBLIC_URL` overrides it and locks the field. |
| Pairing code lifetime | 5 minutes | 1 to 60. |
| Largest file | 25 MB | 1 to 100 MB per upload. |
| Allowed file types | any | Optional MIME allowlist such as `image/*, application/pdf`. Uploads outside it get HTTP 415. |
| Bridge | on | Lets devices open agent-mentioned localhost servers and fetch agent-mentioned files after a prompt. Off also ends open bridge links. |

It also shows the daemon version, both addresses, and where settings and session files are stored.

## Temporary files

Each session has an isolated temporary directory beneath the operating system temp directory:

    <temp>/pi-companion/<session-id>/

On Unix the daemon attempts to set the Pi Companion and session directories to mode 0700.

The browser can upload a file using the composer’s attachment button, or from **Shared files** in the session menu. Composer attachments show previews, file names, sizes and upload status; validation and upload failures appear beside the file. Image thumbnails are limited to safe raster image types. Removing a preview removes that attachment from the draft; deleting a shared upload remains an explicit action. The current daemon upload policy is checked before selection is uploaded, and the daemon remains authoritative. Current constraints:

- 25 MiB maximum per upload by default (Settings); a rejected or interrupted upload leaves no partial file
- optional MIME allowlist: the type guessed from the file name and any specific declared Content-Type must both be allowed
- session ids in paths are limited to `[A-Za-z0-9_-]`, so they can never name a directory outside the sandbox
- filename is reduced to its final path component
- generated opaque file id prefixes the on-disk name
- the daemon never accepts a client-provided destination path
- file deletion accepts only the opaque file id
- deletion verifies the stored path is still inside that session sandbox
- sandbox content is removed 30 seconds after a disconnected session fails to reconnect

The Pi extension exposes:

    companion_temp_files

which returns the sandbox file paths available to the agent, and:

    companion_delete_temp_file

which destroys one temporary file by opaque id.

This means the agent can consume uploaded artifacts using its normal file capabilities while Pi Companion retains ownership of upload placement and cleanup.

### Preview agent links and shared files

Select a link in an agent reply or formatted automation output to open Companion's preview dialog. Public HTTPS links first show the destination; choose **Load website preview** to contact that site from your current browser. Websites that block embedding require **Open in new tab**. Plain `http://` sites, IP-address URLs and other non-localhost addresses are not proxied; use **Open in new tab**. Localhost servers and local files use the [Companion bridge](#companion-bridge).

In **Shared files**, use **All files**, **Agent**, or **You** to filter by who uploaded the file; filename search works within that filter. Choose **Preview** for a registered upload. Raster images up to 20 MiB open in the full-screen viewer; files up to 2 MiB can display as escaped text or a static HTML snapshot. HTML scripts, navigation and external assets are disabled; JavaScript-dependent pages need the original file outside Companion. Unsupported or larger files remain downloadable.

To share a generated local report, the agent must first upload the chosen file through the existing local-admin upload API (`POST /api/sessions/{session_id}/files?source=agent`, multipart field `file`). The agent can then link its unique shared filename, returned sandbox path or session download URL. Companion resolves these references to an existing opaque file id. A path that is not an upload can only be fetched through the confirmed [bridge](#companion-bridge). Previewing a file or website does not use a browser on that computer; only a [live view](#local-servers-and-live-pages) does. See [Security model](SECURITY.md#web-ui-hardening) for isolation and privacy limits.

### Images in the conversation

Pictures a tool returns to Pi (a browser screenshot, an image file it reads) appear under the activity they came from, as one picture or a row to scroll. Local images in a reply (`![Totals](out/totals.png)`) appear in place, and images you attached show in your message. Tap one to open the viewer: swipe or use the arrow keys for the other images of the same turn, tap to zoom, or download it.

Tool pictures are PNG, JPEG, GIF or WebP, at most four per call and 7.5 MB together. Turning the bridge off stops this. They are stored as **Agent** files of the session, so they share its storage limit and are deleted with it. An image a reply mentions is copied when it scrolls into view, under the same rules as a [fetched file](#companion-bridge). Images on other servers are shown as links, so reading a reply never contacts them.

### Companion bridge

The device can act on what the agent mentions, without any tunnel changes. Links in a reply, and inline `code` that unmistakably names a file or a localhost server (underlined when actionable), open a prompt first. Nothing is fetched or relayed until you confirm, except raster images: a reply shows those directly, and tapping a link to one opens it.

| The agent mentions | You confirm | What happens |
|---|---|---|
| `http://localhost:3000` (also `127.0.0.1`, `[::1]`, `0.0.0.0`) | **Open server** | The daemon mints an unguessable link that lives on a five-minute lease (an open preview renews it every minute) for that loopback server. It opens as a [live view](#local-servers-and-live-pages), or in a sandboxed frame relayed through `/bridge/<token>/...`. Closing the preview ends the link (**Open in new tab** only works while it is open). |
| `/work/app/out/report.html`, `~/notes.md`, `docs/guide.md`, `file:///...` | **Fetch and preview** or **Fetch and download** | The daemon copies the file into the session's shared files (as an **Agent** upload). The usual preview and download controls take over. Fetching again refreshes the copy. |

Limits, all enforced by the daemon, not the UI:

- Servers: `http://` on loopback only, the exact address (port included) must appear in the session's agent output, and Companion's own ports (43721/43722 or their overrides) are never bridged. Closing the preview, turning the bridge off, unsharing the session, archiving it, revoking the device or Pi stopping ends links for good, including responses already streaming; they are never revived. While Pi is disconnected nothing is bridged. If a close cannot reach the daemon (offline), it is retried and the link still lapses with its lease.
- Each preview gets its own link, so two previews of one server never share it (16 per device per session). Relays are capped at 32 at once; streamed responses at 100 MiB, five minutes and 60 idle seconds; pages that are rewritten must arrive within 30 seconds (10 idle) or fail with 504.
- Files: the path (symlinks resolved) must be inside the session's working directory, that session's own Companion temp folder, or `<temp>/pi-companion/.shared`. Other sessions' folders are never reachable. It must appear in the session's agent output as a whole path (`report.html.bak` does not vouch for `report.html`), be a regular file within the upload limit and MIME allowlist, and must not look like credentials (`.env*`, `.git`, `.ssh`, `.aws`, `*.pem`, `secrets.json`, `.git-credentials`, Companion's own state, and similar). Filename rules are a best-effort safety net, not a guarantee; the confirmation prompt is the real control. A session that reports no usable working directory cannot fetch files. What you typed into a prompt cannot vouch for a path or server. Paths with spaces work when written plainly or percent-encoded.
- Live views: at most three at once, each a separate browser that ends with its link. Its page can use other local servers, such as an API on another port, but only servers the agent mentioned open as pages. It can reach public addresses, but never Companion's own ports, other live views or other machines on the local network. Downloads and file choosers are off.
- Relayed pages run in an opaque origin: no cookies are relayed. Root-relative URLs and absolute URLs to the bridged port (`http://localhost:3000/app.js` in `src`/`href`/`url()`/`@import`) are rewritten in HTML, CSS and JS; `fetch`/`Request`, XHR, `EventSource`, `sendBeacon` and `WebSocket` are redirected at runtime. WebSocket tunnels go only to the server the link was opened for, are capped, and end with the link. This is best effort (`srcset` and URLs built in script are not covered). Web Workers are not supported: the sandboxed frame has an opaque origin.
- Automation sessions cannot use the bridge.

See [Security model](SECURITY.md#companion-bridge).

### Camera access through Cloudflare or another HTTPS proxy

Camera scanning works through an HTTPS tunnel; Companion serves `Permissions-Policy: camera=(self)`. A proxy response-header rule that replaces it with `camera=()` blocks the camera before the browser can ask permission. JavaScript cannot override that restriction.

For a Cloudflare **Modify Response Header** rule scoped to your Companion hostname (for example, `http.host eq "companion.readynaz.com"`), set `Permissions-Policy` to:

```text
geolocation=(), camera=(self), microphone=(), payment=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=()
```

Exclude the Companion hostname from any broader rule that still sets `camera=()`, and check Workers or other proxies for duplicate overrides. Keep Cloudflare Access authentication enabled and tunnel only the paired-device listener. Open Companion directly, not inside an iframe. After signing in, verify the final page response in browser DevTools → Network: its camera directive must be `camera=(self)`. The Access login redirect is not the app response. Reload the app (and restart an older daemon after upgrading), then allow Camera in browser site permissions. Manual pairing-code entry remains available.

## Workspace and tunnel connection errors

If a tunnel closes, the workspace stops, or your device loses its network, Companion shows an actionable **Workspace connection interrupted** notice with **Retry now** and reconnect instructions. On initial connection failure, it shows **Workspace unavailable**, not a misleading empty session list or “session not found.” Gateway errors (including HTTP 502/503/504 and tunnel-provider errors) are translated into readable messages rather than raw HTML or JSON parse errors. A browser cannot always distinguish a closed tunnel from a daemon, DNS or network failure, so these messages describe possible causes rather than claiming certainty.

- Ordinary API requests and live-connection handshakes time out after 10 seconds; uploads allow 60 seconds.
- Reconnection uses bounded backoff and retries when the device returns online. **Retry now** is available immediately.
- Previously loaded activity may be stale. Failed sends keep your draft; messages and uploads are never automatically resent.
- Network/tunnel errors preserve pairing. Explicit computer disconnects still require manual reconnect; revoked credentials still require pairing again.
- Restart the tunnel, keep the workspace running, and run `/companion` in Pi if the daemon is not running. If the tunnel URL changed, open the new HTTPS device URL; a different hostname/origin may require pairing again in that browser.

A previously cached PWA shell can also explain gateway failures on reload. If the app has never loaded successfully on that device and no shell is cached, the browser/tunnel provider owns the initial error page; Companion cannot display its own UI until its assets are reachable.

## Session identity

Companion uses Pi's persistent session ID, so restarting, resuming, or re-enabling sharing replaces the same dashboard entry instead of creating a duplicate. Unnamed sessions use the first text-bearing user prompt in the current branch as their title (whitespace-normalized and capped at 120 characters), with the project folder as a fallback before a prompt exists. `/name` overrides that title and updates the dashboard live; clearing the name restores the prompt-derived title.

Every registered Pi session publishes a compact display model to the daemon:

- session name
- short title
- status: active, idle, or stopped
- main model
- thinking effort
- working directory and process id
- remote-control state

Stopped sessions remain visible in the daemon registry so the dashboard does not lose context when a Pi process exits. Their controls are disabled and their temporary sandbox is cleaned after the reconnect grace period. Use **Archive session** on the list or in the session menu to remove a disconnected/stopped entry. The daemon rejects removal of active, idle, waiting, or otherwise connected sessions. Archiving removes only the daemon entry; it never deletes Pi history, project files or other files on disk. Temporary uploads still follow the existing disconnect cleanup lifecycle. Reopening a previously shared Pi session registers it again automatically; otherwise use `/companion`. Entries created by older versions with random IDs can be archived once disconnected.

## UI

A single-page SvelteKit app, embedded in the daemon binary:

| Page | Who sees it | What it is for |
|---|---|---|
| Overview | everyone | Dot-field hero, live counts, sessions that need your answer, a labeled live-session table, and a spaced onboarding/help panel with Claymorphism actions |
| Sessions | everyone | Searchable, filterable full-width session rows (Working / Waiting / Ended); the whole row opens the session, the status badge sits top-right, and ended sessions offer a safe Archive action. Paired devices only see shared sessions |
| Session detail | everyone | Activity-first transcript with Markdown, highlighted code, Mermaid diagrams, collapsible tool output/thinking and question sheets. Compact header and navigation leave more space for the shell. The expanding composer includes a Steer toggle and Stop while Pi works, a Plan toggle and attachment previews; Plan uses the existing `/plan` command, not an agent permission setting. The top-right menu opens Changes, Files, Background work, Tasks, Change model, Compact session and Reload session, and Archive session once the session ended. The session header shows a status dot; clicking its title reveals status and session metadata. Changes offers All, By Pi and Committed views, worktree selection when there are several, a filename filter, and previous/next file navigation. Files without previews remain listed; selecting a file resets patch scrolling |
| Devices | local console only | Pairing, connection status, disconnect and revoke |
| Settings | everyone | Theme, notification and camera permissions; on the console also daemon settings with a save bar that appears only for unsaved edits |
| Help, Privacy, Terms | everyone | Setup stepper, commands, tools, troubleshooting; data handling; terms of use. Help is opened from the Overview |

The Live indicator in the header and sidebar opens the connection sheet (status, version and, on this computer, the console and device addresses and data folders).

The **By Pi** view of Changes shows dirty files with successful file-operation records in that session, including Pi Jar subagent files explicitly applied to the parent checkout. In the conversation, agent writes and edits have collapsed content previews and a separate detail dialog. Shell-only edits or delegates without an applied-file report may be missing, and a shared file’s patch can contain other sessions’ hunks. Reload the Pi extension to enable this scope in an existing session.

The session’s three-dot menu opens **Background work** (shells and subagents with live elapsed time) and **Tasks** (a scrollable checklist with statuses and subtasks). Elapsed time uses the source start timestamp when available, otherwise the first active report; it freezes while disconnected. Select a task to open a separate dialog with its latest reported shell output or agent report. This is a bounded snapshot, not a live log or full agent transcript.

Pi Jar tasks are restored from complete task events on the active session branch, including lists larger than its tool-result preview. Other task extensions can publish complete snapshots without importing Companion:

```ts
pi.events.emit('companion:tasks', {
  sessionId: ctx.sessionManager.getSessionId(), // guards against late reports from another session
  items: [
    { id: 'review', title: 'Review changes', status: 'in_progress', activeForm: 'Reviewing changes' },
    { id: 'tests', title: 'Run tests', status: 'pending' }
  ]
});
```

Statuses are `pending`, `in_progress` or `completed`. Use at most 50 items, short alphanumeric/hyphen IDs, and one subtask level with parents listed first. Optional `details` supplies context; `{ items: [] }` clears the list. Snapshots are saved on the active branch; malformed snapshots and mismatched session IDs are ignored. Arbitrary todo-tool output is not interpreted as a complete task list.

Git problems in the Changes panel (for example a folder that is not a git repository) show as a toast, never in the transcript.

Design notes:

- light and dark themes with a system default, applied before first paint so there is no flash
- claymorphism: solid surfaces with an outer drop shadow plus inset highlight and shade (no blur or glass); small icons are Lucide line icons on raised clay wells, feature art is 3D clay renders from [3dicons](https://3dicons.co) (CC0)
- warm amber on graphite or paper, matching the logo; system fonts only, so nothing loads from the network. highlight.js and Mermaid load only when a reply contains code or a diagram
- the window never scrolls. The sidebar, page content, activity feed, file list, diff, chips and tabs each scroll inside their own container, and the composer stays put
- the shell gently breathes while the displayed session is working, with a slower [thinking animation](docs/thinking.webp) and a soft progress sweep on the mobile header; it stops when idle or disconnected and respects reduced-motion preferences
- the activity feed follows new output and stops following when you scroll up ("Jump to latest" brings you back)
- installable PWA: scoped manifest with explicit 192×192 and 512×512 PNG icons plus a maskable icon, standalone display mode, Apple home-screen metadata, and a service worker that caches only the public shell and static assets; API/session traffic and uploads are never cached
- mobile: bottom tab bar (hidden on a session page, so the chat and agent activity get the whole screen), safe-area insets, 44px touch targets, 16px inputs (no iOS zoom), Enter inserts a newline on touch keyboards
- accessibility: skip link, visible focus rings, labeled controls and table metadata, accessible session menus, live regions for the feed and questions, reduced-motion support
- the dot field is Raksara's component, loaded when the browser is idle, paused when hidden, and static under reduced motion. It opens on the Pi Companion mark, then morphs through a computer, a phone and a terminal
- dropping a file anywhere outside the Shared files drop zone is ignored. Without this, the browser tries to open the file itself (Firefox reports this as "may not load or link to file:///")

### Caching and updates

The UI is built with `adapter-static` in SPA mode (`200.html` fallback) and embedded with `rust-embed`:

- `/_app/immutable/**` is content-hashed and served with `Cache-Control: public, max-age=31536000, immutable`
- the shell, `version.json` and icons are served with `no-cache` and a strong ETag, so a reload costs a 304 until something changes
- unknown file-like paths return 404 instead of the HTML shell, so a stale tab never parses HTML as JavaScript
- the app polls `version.json` every minute; when a new build is detected it shows a reload banner and the next navigation loads the new version
- HTML responses carry a same-origin Content-Security-Policy and `X-Frame-Options: DENY`

Generated `server/web-dist` files are not committed. CI builds them once and every native build embeds the same bundle.

## Browser controls

The initial slice supports:

- multiple live Pi sessions
- prompt
- steer
- stop (abort)
- compact and reload
- /plan
- git diff
- streamed lifecycle/tool/message events
- companion ask-user requests
- temporary file upload/list/delete
- paired-device management
- per-session remote-control opt-in

There is deliberately no arbitrary shell, arbitrary tool invocation, or arbitrary filesystem API.

## Running locally from source

Use this only when developing Pi Companion itself. A published install does not require these steps.

Requirements: Node 22.19+ (matching Pi 1.4.0) and stable Rust.

### Supported Pi versions

The peer dependency stays `*`, as Pi requires for packages. Compatibility is only claimed for the exact releases below, each checked by `npm run test:pi-matrix` (typecheck, the extension suite and a native round trip in a real Pi session with a scripted model):

| Pi | Status |
| --- | --- |
| 1.4.0 | Verified floor |
| 1.8.0 | Verified |
| 1.11.0 | Verified, development default |

Newer Pi features are feature-detected, so an older release keeps the previous behaviour instead of failing. Other releases are untested. The native round trip runs on Linux and macOS without a terminal; TUI interaction and Windows-specific behaviour are not covered by it.

Clone the repository, then:

    npm install
    npm run serve

`npm run serve` builds the embedded Svelte UI and starts the Rust daemon in the foreground. It prints:

      Pi Companion v0.3.2

      Console          http://127.0.0.1:43721
      Paired devices   http://127.0.0.1:43722
      Pairing links    http://127.0.0.1:43722  (default, this computer only; set one in Settings)
      Data             ~/.pi/agent/pi-companion  (0 paired)

If a daemon is already running (for example one a Pi session started automatically), `npm run serve` prints its console address and exits instead of starting a second copy. Stop the running one first (`pkill -f pi-companion-server`) if you want your fresh build to take over. Set `RUST_LOG` (for example `RUST_LOG=debug`) for more detailed logs.

Type checks cover the extension (`tsc`) and the UI (`svelte-check`, warnings fail):

    npm run check

Tests cover the question relay, deferred per-session startup and remote-off/re-enable behavior (including an executable extension/bridge harness), attachment validation and path references, changed-file grouping/filtering, workspace error classification and actual connection-store recovery, install icon dimensions and service-worker cache isolation (`node --test`), plus the daemon's wire protocol, safe session archiving, pairing expiry and code throttling, origin policy, bridge and device reconnects, path traversal, upload limits, MIME allowlist, state-file permissions and multi-session isolation (`cargo test`):

    npm test

Optional browser regressions run with `npm run test:previews` and `npm run test:live`. Like the screenshot generator, this requires Playwright with Chromium (or `PLAYWRIGHT` pointing to its module and `CHROME` to a browser executable). The script uses isolated state and mock external pages to check mobile/desktop automation layouts, malicious HTML isolation, website consent, paired-device credentials/revocation, stale link requests and focus restoration. It does not use real conversations or contact the preview websites.

UI modules import shared code through the `#lib/*` subpath import declared in `ui/package.json` (SvelteKit 3 replaced `$lib`). Subpath imports do not guess extensions, so always write the full file name: `#lib/format.ts`, `#lib/companion.svelte.ts`, `#lib/Icon.svelte`. `ui/tsconfig.json` extends SvelteKit's generated `$app/tsconfig`.

Then, in another shell, start Pi with the extension from this checkout:

    pi -e ./src/index.ts

After you run `/companion`, the extension detects the development daemon already listening on port 43721 and does not launch another daemon.

For hot-reloading UI work, keep the daemon running and use:

    npm run ui:dev

which proxies /api and /ws to the daemon on 43721.

If you start Pi from the checkout without running `npm run serve`, running `/companion` can still auto-start a local daemon build if one exists under `server/target/debug` or `server/target/release`. For predictable UI work, prefer `npm run serve` in one terminal and `pi -e ./src/index.ts` in another.

To regenerate the README screenshots from demo sessions (your running daemon is left alone; the demo daemon uses ports 43731/43732 and a throwaway data folder):

    npm run ui:build && cargo build --release --manifest-path server/Cargo.toml
    node tools/screenshots.mjs

The generator also refreshes automation list/detail/history/editor/results, automated session, and [slash-command suggestions](docs/slash-commands.webp) screenshots. Type `/` in a shared session to search its available extension commands, skills, and prompt templates; use ↑/↓ and Tab/Enter to choose, then send when ready. Built-in terminal-only commands and ordinary tool names are not included. Automated answers-only sessions never expose this picker.

It needs Playwright and `cwebp`. Set `PLAYWRIGHT=/path/to/node_modules/playwright/index.mjs` if Playwright isn't installed in this repo, and `CHROME=/path/to/chrome` to use an existing browser.

To test the same behavior as a published install, stop any development daemon first and install the package normally:

    pi install npm:@yunazgr/pi-companion

Then start Pi. Extension startup ensures the released daemon is available; use `/remote-control` only for sessions you want to share.

## Releases

The package carries the required `pi-package` keyword, which makes the published npm package eligible for discovery in the Pi package gallery (https://pi.dev/packages). The manifest also includes focused discovery keywords such as `pi-extension`, `pi-coding-agent`, `remote-control`, and `session-dashboard`. Host-provided packages (@earendil-works/pi-coding-agent, typebox) are peer dependencies, as Pi requires.

GitHub Actions run only for release tags. Pushing ordinary commits or opening pull requests does not trigger any workflow; CI can also be started manually with workflow_dispatch.

A tag matching vX.Y.Z triggers both the CI and release workflows.

Before publishing, the workflow requires X.Y.Z to match both package.json and server/Cargo.toml. It then runs TypeScript and Rust checks, builds native daemon archives for Linux x86_64, macOS arm64, macOS x86_64, and Windows x86_64, generates SHA-256 checksums, and creates a GitHub Release.

Only after the GitHub Release exists, the same tag publishes @yunazgr/pi-companion to npm with provenance through npm Trusted Publishing (GitHub OIDC). No long-lived NPM_TOKEN is required. The trusted publisher should point to GitHub owner ygrip, repository pi-companion, workflow release.yml. Git installs need no npm credential.

On extension load, Companion downloads `pi-companion-server-<os>-<arch>` for its own package version (`releases/download/v<version>/`) if needed, verifies `SHA256SUMS` and the binary version, and caches it under `~/.pi/agent/pi-companion/bin/<version>/`. Upgrades prepare the replacement before gracefully stopping the older daemon. Git installs ahead of the newest release must provide a matching local build; missing releases never trigger a downgrade or shutdown.

## Security boundary

The design follows a few non-negotiable rules:

- local admin and remote device surfaces use different ports
- both listeners bind to loopback
- only the remote listener should ever sit behind a tunnel
- pairing invitations are single-use and expire after five minutes; wrong short codes are throttled
- paired-device secrets are stored only as SHA-256 hashes, in a 0600 state file
- strict Origin checks: the paired-device surface accepts WebSocket upgrades and POST/DELETE only from its own loopback address, the public URL or `PI_COMPANION_ALLOWED_ORIGINS`, and refuses any foreign Origin; the console accepts only its own loopback origin, so a web page cannot drive Pi through it
- remote devices only see sessions with remoteEnabled=true
- uploads are placed only in daemon-created session sandboxes, within the size limit and optional MIME allowlist
- file deletion is id-based and boundary checked
- there is no generic shell endpoint
- Pi remains the authority that performs agent actions

## Next hardening milestones

1. Add per-device session permissions in addition to session opt-in.
2. Bound browser event queues by both item count and bytes, dropping low-priority deltas first.
3. Add upload count/quota limits per session.
4. Package signed/notarized daemon binaries and service installation for macOS/Linux/Windows.

## License

[Mozilla Public License 2.0](LICENSE). See [licensing scope and notices](LICENSING.md) and [branding](TRADEMARKS.md).
