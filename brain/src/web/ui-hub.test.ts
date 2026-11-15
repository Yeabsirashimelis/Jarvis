import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { UiHub, type UiMessage } from "./ui-hub.ts";

async function withHub(run: (hub: UiHub, connect: () => Promise<{ ws: WebSocket; messages: UiMessage[] }>) => Promise<void>) {
  const hub = new UiHub();
  const server = createServer();
  server.on("upgrade", (req, socket, head) => hub.wss.handleUpgrade(req, socket, head, (ws) => hub.wss.emit("connection", ws, req)));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ui`;
  const open: WebSocket[] = [];
  const connect = () =>
    new Promise<{ ws: WebSocket; messages: UiMessage[] }>((resolve) => {
      const ws = new WebSocket(url);
      const messages: UiMessage[] = [];
      open.push(ws);
      ws.on("message", (d) => {
        messages.push(JSON.parse(d.toString()));
        if (messages.length === 1) resolve({ ws, messages });
      });
    });
  try {
    await run(hub, connect);
  } finally {
    open.forEach((ws) => ws.close());
    hub.close();
    await new Promise((r) => server.close(r));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 50));

test("sends a snapshot of the current state to a new page", async () => {
  await withHub(async (hub, connect) => {
    hub.setState("thinking");
    hub.chat("user", "Tell me about Acme.");
    hub.startTask("Researching Acme");

    const { messages } = await connect();
    const snapshot = messages[0];
    assert.equal(snapshot.type, "snapshot");
    if (snapshot.type !== "snapshot") return;
    assert.equal(snapshot.state, "thinking");
    assert.equal(snapshot.chat[0].text, "Tell me about Acme.");
    assert.equal(snapshot.tasks[0].status, "running");
  });
});

test("broadcasts changes to every open page", async () => {
  await withHub(async (hub, connect) => {
    const a = await connect();
    const b = await connect();
    hub.setState("speaking");
    const id = hub.startTask("Writing document");
    hub.finishTask(id, true, "Saved as PDF");
    await settle();

    for (const page of [a, b]) {
      assert.deepEqual(page.messages.slice(1).map((m) => m.type), ["state", "task", "task"]);
      const last = page.messages.at(-1)!;
      assert.equal(last.type === "task" && last.task.status, "done");
    }
  });
});

test("streams voice levels without adding them to the snapshot", async () => {
  await withHub(async (hub, connect) => {
    const page = await connect();
    hub.level(0.12, 0);
    await settle();
    assert.deepEqual(page.messages.at(-1), { type: "level", mic: 0.12, voice: 0 });
    assert.ok(!("level" in hub.state));
  });
});

test("passes typed messages from a page to the assistant", async () => {
  await withHub(async (hub, connect) => {
    const said: string[] = [];
    hub.on("say", (text) => said.push(text));
    const { ws } = await connect();
    ws.send(JSON.stringify({ type: "say", text: "  What's the weather?  " }));
    ws.send(JSON.stringify({ type: "say", text: "   " }));
    ws.send("not json");
    await settle();
    assert.deepEqual(said, ["What's the weather?"]);
  });
});

test("shows pending approvals and passes the user's decision on", async () => {
  await withHub(async (hub, connect) => {
    const request = { id: 7, title: "Delete 3 files", detail: "To the Recycle Bin.", createdAt: new Date().toISOString() };
    hub.approvalRequested(request);

    const page = await connect();
    const snapshot = page.messages[0];
    assert.ok(snapshot.type === "snapshot");
    assert.deepEqual(snapshot.approvals, [request]);

    const decisions: [number, boolean][] = [];
    hub.on("approve", (id, approved) => decisions.push([id, approved]));
    page.ws.send(JSON.stringify({ type: "approve", id: 7, approved: true }));
    page.ws.send(JSON.stringify({ type: "approve", id: "7", approved: "yes" }));
    await settle();
    assert.deepEqual(decisions, [[7, true]]);

    hub.approvalResolved(7, true);
    await settle();
    assert.deepEqual(page.messages.at(-1), { type: "approval_done", id: 7, approved: true });
    assert.deepEqual(hub.state.approvals, []);
  });
});

test("a feed item with a key replaces the older one with the same key", async () => {
  await withHub(async (hub, connect) => {
    hub.feed("Google account connected: a@gmail.com", "done", undefined, "google:a@gmail.com");
    hub.feed("Report ready", "done");
    hub.feed("Google account disconnected: a@gmail.com", "info", undefined, "google:a@gmail.com");
    hub.feed("Google account connected: a@gmail.com", "done", undefined, "google:a@gmail.com");
    const { messages } = await connect();
    const snapshot = messages[0];
    assert.ok(snapshot.type === "snapshot");
    assert.deepEqual(snapshot.feed.map((f) => f.text), ["Google account connected: a@gmail.com", "Report ready"]);
  });
});
