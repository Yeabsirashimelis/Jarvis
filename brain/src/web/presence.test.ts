import { test } from "node:test";
import assert from "node:assert/strict";
import { failed, Presence, taskLabel } from "./presence.ts";
import { UiHub } from "./ui-hub.ts";

const call = (name: string, args: object) => ({ id: "1", name, arguments: JSON.stringify(args) });

test("describes tool calls as task labels", () => {
  assert.equal(taskLabel(call("research", { question: "Is Acme a good employer?" })), "Researching: Is Acme a good employer?");
  assert.equal(taskLabel(call("play_music", { query: "Yellow", platform: "youtube_music" })), "Playing Yellow on youtube music");
  assert.equal(taskLabel(call("open_app", { name: "VS Code" })), "Opening VS Code");
  assert.equal(taskLabel(call("remember", { content: "x" })), null);
});

test("treats errors and refusals as failed tasks", () => {
  assert.equal(failed("Error: disk on fire"), true);
  assert.equal(failed("Couldn't find usable sources"), true);
  assert.equal(failed("Opened Calculator."), false);
});

test("follows a spoken turn from listening to idle", async () => {
  const hub = new UiHub();
  const presence = new Presence(hub, { reports: "/files/reports", documents: "/files/documents" });
  try {
    presence.listening();
    assert.equal(hub.state.state, "listening");

    presence.sent({ type: "transcript", turn: 1, text: "Hi" });
    assert.equal(hub.state.state, "thinking");

    presence.sent({ type: "speak", turn: 1, text: "Hello." });
    assert.equal(hub.state.state, "speaking");
    presence.sent({ type: "reply_end", turn: 1 });
    // "Hello." takes about 0.7 seconds to say.
    assert.equal(hub.state.state, "speaking");
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(hub.state.state, "idle");

    assert.deepEqual(hub.state.chat.map((c) => `${c.role}: ${c.text}`), ["user: Hi", "jarvis: Hello."]);
  } finally {
    hub.close();
  }
});

test("shows tools as tasks and files as feed links", () => {
  const hub = new UiHub();
  const presence = new Presence(hub, { reports: "/files/reports", documents: "/files/documents" });
  try {
    const finish = presence.toolStarted(call("research", { question: "Acme?" }));
    assert.equal(hub.state.tasks[0].status, "running");
    finish?.("Verdict: Acme is fine.");
    assert.equal(hub.state.tasks[0].status, "done");

    presence.artifact({ kind: "report", title: "Acme?", path: "C:\\Users\\x\\Documents\\Jarvis\\Research\\2026-acme report.html" });
    assert.deepEqual(hub.state.feed[0], {
      at: hub.state.feed[0].at,
      text: "Report ready: Acme?",
      kind: "done",
      link: "/files/reports/2026-acme%20report.html",
    });
  } finally {
    hub.close();
  }
});

test("returns to idle when the core listened but nobody spoke", () => {
  const hub = new UiHub();
  const presence = new Presence(hub, { reports: "/files/reports", documents: "/files/documents" });
  try {
    presence.listening();
    assert.equal(hub.state.state, "listening");
    presence.cancelled();
    assert.equal(hub.state.state, "idle");
  } finally {
    hub.close();
  }
});

test("goes back to thinking after an acknowledgement while the request continues", async () => {
  const hub = new UiHub();
  const presence = new Presence(hub, { reports: "/files/reports", documents: "/files/documents" });
  try {
    presence.thinking("Research Acme.");
    presence.sent({ type: "speak", turn: 1, text: "On it." });
    assert.equal(hub.state.state, "speaking");
    // "On it." takes about 0.7 seconds; the research is still running after that.
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(hub.state.state, "thinking");
  } finally {
    hub.close();
  }
});

test("doesn't stay stuck on listening when nothing comes back", async () => {
  const hub = new UiHub();
  const presence = new Presence(hub, { reports: "/r", documents: "/d" }, { stuckMs: 80 });
  try {
    presence.listening();
    assert.equal(hub.state.state, "listening");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(hub.state.state, "idle");
    assert.match(hub.state.feed[0].text, /No reply came back/);

    // A running task (say, research) is progress, not a hang.
    presence.thinking("Research Acme");
    presence.toolStarted({ id: "1", name: "research", arguments: '{"question":"Acme"}' });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(hub.state.state, "thinking");
  } finally {
    hub.close();
  }
});

test("a tool can mark its task as waiting on the user or partly done", () => {
  const hub = new UiHub();
  const presence = new Presence(hub, { reports: "/r", documents: "/d" });
  try {
    const call = { id: "1", name: "play_music", arguments: '{"query":"Yellow"}' };
    presence.toolStarted(call)!("No platform chosen and no default saved.", "waiting");
    presence.toolStarted(call)!("Couldn't find the exact track on Spotify, so opened Spotify search.", "partial");
    presence.toolStarted(call)!("Couldn't reach Spotify.");
    assert.deepEqual(hub.state.tasks.map((t) => t.status), ["waiting", "partial", "failed"]);
  } finally {
    hub.close();
  }
});
