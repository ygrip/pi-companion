import assert from "node:assert/strict";
import { test } from "node:test";
import { goalNotice, goalToolFailed } from "../src/goal-activity.ts";
import { replayActivity } from "../ui/src/lib/activity.ts";

const text = 'No approved verification command for R2. Use /goal check-resume R2 ["command","arg"].';

test("a visible, explicitly shareable Pi Jar status survives Activity replay", () => {
  const message = { customType: "pi-jar.goal-status", display: true, content: "local only", details: { remote: text } };
  const payload = goalNotice(message);
  assert.deepEqual(payload, { text });
  assert.equal(goalNotice({ ...message, display: false }), undefined);
  assert.equal(goalNotice({ ...message, customType: "pi-jar.goal-context" }), undefined);
  assert.equal(goalNotice({ ...message, details: {} }), undefined);
  assert.equal(goalNotice({ ...message, details: { remote: "x".repeat(2049) } })?.text.length, 2048);
  assert.deepEqual(replayActivity([{ type: "event", event: "goal.status", at: 20, payload }])
    .map(({ kind, title, body, at }) => ({ kind, title, body, at })), [{ kind: "notice", title: "Pi Jar goal", body: text, at: 20 }]);
});

test("a refused jar_goal action is not shown as successful", () => {
  const isError = goalToolFailed("jar_goal", { ok: false });
  assert.equal(isError, true);
  assert.equal(goalToolFailed("jar_goal", { ok: true }), false);
  assert.equal(goalToolFailed("jar_goal", null), false);
  assert.equal(goalToolFailed("read", { ok: false }), false);
  assert.equal(replayActivity([{ type: "event", event: "tool.end", payload: { toolName: "jar_goal", isError } }])[0]?.status, "error");
});
