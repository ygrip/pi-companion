//! Delivery receipts across the browser, daemon and bridge sockets.

use super::*;

fn prompt(id: &str) -> Value {
    json!({ "sessionId": "s1", "requestId": id, "command": { "type": "steer", "text": "change course" } })
}

fn submissions(id: &str, status: &str) -> Value {
    json!({ "type": "session.update", "session": { "submissions": [
        { "id": id, "status": status, "text": "change course", "deliverAs": "steer" }
    ] } })
}

#[tokio::test]
async fn a_repeated_request_is_dispatched_once_and_shown_once_after_pi_takes_it() {
    let state = test_state();
    let addr = serve(local_router(state.clone())).await;
    let mut browser = ws_connect(addr, "/ws/browser", Some(CONSOLE_ORIGIN), None).await.unwrap();
    let mut pi = bridge(addr, "s1", false).await;
    next_matching(&mut browser, |v| v["type"] == "session.register").await;
    send_json(&mut pi, json!({ "type": "session.update", "session": { "submissions": [] } })).await;
    next_matching(&mut browser, |v| v["type"] == "session.update").await;

    send_json(&mut browser, prompt("submission-1")).await;
    let held = next_matching(&mut pi, |v| v["type"] == "command").await["requestId"].as_str().unwrap().to_string();
    assert!(state.activity.read().await.snapshot("s1")["messages"].as_array().unwrap().is_empty(), "no message before Pi takes it");

    send_json(&mut browser, prompt("submission-1")).await;
    let replay = next_matching(&mut browser, |v| v["type"] == "command.receipt" && !v["delivery"].is_null()).await;
    assert_eq!(replay["delivery"]["status"], "dispatched");

    send_json(&mut pi, submissions(&held, "queued")).await;
    send_json(&mut pi, submissions(&held, "observed")).await;
    let shown = next_matching(&mut browser, |v| v["type"] == "bridge.event").await;
    assert_eq!(shown["message"]["payload"]["requestId"], "submission-1");
    send_json(&mut pi, submissions(&held, "observed")).await;
    // A command for Pi after the replays proves neither replay reached it.
    send_json(&mut browser, prompt("submission-2")).await;
    let next = next_matching(&mut pi, |v| v["type"] == "command").await;
    assert_eq!(next["requestId"], submission_ids::internal(LOCAL_OWNER, "submission-2"));
    assert_eq!(state.activity.read().await.snapshot("s1")["messages"].as_array().unwrap().len(), 1);

    pi.close(None).await.unwrap();
    next_matching(&mut browser, |v| v["patch"]["status"] == "reconnecting").await;
    let (status, body) = call(&local_router(state.clone()), get("/api/sessions/s1/submissions", Some(CONSOLE_ORIGIN), None)).await;
    assert_eq!(status, StatusCode::OK);
    let receipts: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(receipts[0]["status"], "observed");
    assert_eq!(receipts[1]["status"], "unconfirmed", "a lost bridge never turns into success");
}

#[tokio::test]
async fn a_message_pending_across_a_daemon_restart_is_shown_once_pi_takes_it() {
    let state = test_state();
    let addr = serve(local_router(state.clone())).await;
    let mut browser = ws_connect(addr, "/ws/browser", Some(CONSOLE_ORIGIN), None).await.unwrap();
    // A fresh daemon learns of the waiting message only from the bridge.
    let mut pi = bridge(addr, "s1", false).await;
    send_json(&mut pi, submissions("submission-1", "queued")).await;
    send_json(&mut pi, submissions("submission-1", "observed")).await;
    let shown = next_matching(&mut browser, |v| v["type"] == "bridge.event").await;
    assert_eq!(shown["message"]["payload"]["requestId"], "submission-1");

    // A final status for an unknown message is old news and is not replayed.
    send_json(&mut pi, submissions("submission-0", "observed")).await;
    send_json(&mut pi, json!({ "type": "session.update", "session": { "status": "idle" } })).await;
    next_matching(&mut browser, |v| v["patch"]["status"] == "idle").await;
    assert_eq!(state.activity.read().await.snapshot("s1")["messages"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn replacing_a_live_bridge_socket_settles_its_waiting_messages() {
    let state = test_state();
    let addr = serve(local_router(state.clone())).await;
    let mut browser = ws_connect(addr, "/ws/browser", Some(CONSOLE_ORIGIN), None).await.unwrap();
    let mut old = bridge(addr, "s1", false).await;
    next_matching(&mut browser, |v| v["type"] == "session.register").await;
    send_json(&mut browser, prompt("submission-1")).await;
    next_matching(&mut old, |v| v["type"] == "command").await;

    let _new = bridge(addr, "s1", false).await;
    next_matching(&mut browser, |v| v["type"] == "session.register").await;
    let (_, body) = call(&local_router(state.clone()), get("/api/sessions/s1/submissions", Some(CONSOLE_ORIGIN), None)).await;
    let receipts: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(receipts[0]["status"], "unconfirmed");
}

async fn request_preview(browser: &mut Ws, pi: &mut Ws, request_id: &str) -> Value {
    let command = json!({ "type": "git_diff", "requestId": request_id, "reveal": "secrets.txt" });
    send_json(browser, json!({ "sessionId": "s1", "command": command })).await;
    next_matching(pi, |v| v["type"] == "command").await["command"]["requestId"].clone()
}

#[tokio::test]
async fn a_diff_preview_reaches_only_the_connection_that_asked_for_it() {
    let state = test_state();
    let addr = serve(local_router(state.clone())).await;
    let mut first = ws_connect(addr, "/ws/browser", Some(CONSOLE_ORIGIN), None).await.unwrap();
    let mut second = ws_connect(addr, "/ws/browser", Some(CONSOLE_ORIGIN), None).await.unwrap();
    let mut pi = bridge(addr, "s1", false).await;
    next_matching(&mut first, |v| v["type"] == "session.register").await;
    next_matching(&mut second, |v| v["type"] == "session.register").await;

    // Both browsers happen to use the same id; the daemon tells them apart.
    let first_id = request_preview(&mut first, &mut pi, "preview-1").await;
    let second_id = request_preview(&mut second, &mut pi, "preview-1").await;
    assert_ne!(first_id, second_id);
    send_json(&mut pi, json!({ "type": "git.diff", "requestId": first_id, "diff": "for the first" })).await;
    send_json(&mut pi, json!({ "type": "git.diff", "requestId": second_id, "diff": "for the second" })).await;

    for (browser, expected) in [(&mut first, "for the first"), (&mut second, "for the second")] {
        let reply = next_matching(browser, |v| v["message"]["type"] == "git.diff").await;
        assert_eq!(reply["message"]["diff"], expected);
        assert_eq!(reply["message"]["requestId"], "preview-1");
    }
}

#[tokio::test]
async fn two_devices_using_the_same_id_keep_separate_submissions() {
    let state = test_state();
    let addr = serve(local_router(state.clone())).await;
    let mut pi = bridge(addr, "s1", true).await;
    let (reply, _replies) = mpsc::channel(1);
    let text = prompt("submission-1").to_string();

    let mut held = Vec::new();
    for owner in ["phone", "tablet"] {
        forward_device_command(&state, &text, true, owner, &reply).await;
        let command = next_matching(&mut pi, |v| v["type"] == "command").await;
        held.push(command["requestId"].as_str().unwrap().to_string());
        let retry = forward_device_command(&state, &text, true, owner, &reply).await.unwrap();
        assert_eq!(retry["delivery"]["requestId"], "submission-1", "a retry is answered, not dispatched again");
    }
    assert_ne!(held[0], held[1]);

    record_submissions(&state, "s1", submissions(&held[0], "observed").pointer("/session/submissions")).await;
    assert_eq!(state.receipts.lock().await.list("phone", "s1", now_millis())[0]["status"], "observed");
    assert_eq!(state.receipts.lock().await.list("tablet", "s1", now_millis())[0]["status"], "dispatched");

    let mut event = json!({ "type": "session.update", "patch": { "submissions": [{ "id": held[0] }, { "id": held[1] }] } });
    submission_ids::localize("phone", &mut event);
    assert_eq!(event["patch"]["submissions"][0]["id"], "submission-1");
    assert_eq!(event["patch"]["submissions"][1]["id"], held[1].as_str());
}
