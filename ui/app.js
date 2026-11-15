// Command Center: mirrors what Jarvis is doing, live, and lets you type to her.

import { Core } from "./core.js";
import { Loudness } from "./loudness.js";
import { outcome } from "./outcome.js";

const $ = (id) => document.getElementById(id);

const STATE_LABELS = {
  idle: "STANDING BY",
  listening: "LISTENING",
  thinking: "THINKING",
  speaking: "SPEAKING",
};

const view = { state: "idle", tasks: [], feed: [], coreConnected: false, online: false };
const core = new Core($("core"));

function time(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const child of [].concat(children)) node.append(child);
  return node;
}

// --- State and conversation -------------------------------------------------

function setState(state) {
  document.body.classList.remove("state-idle", "state-listening", "state-thinking", "state-speaking");
  document.body.classList.add(`state-${state}`);
  view.state = state;
  renderStateLabel();
  core.setState(state);
  if (state === "listening") $("caption").textContent = "I'm listening…";
}

function renderStateLabel() {
  // While she waits on a decision, "standing by" would undersell it.
  const waiting = view.state === "idle" && $("approvals").children.length > 0;
  $("state-label").textContent = waiting ? "AWAITING YOUR APPROVAL" : STATE_LABELS[view.state] ?? view.state.toUpperCase();
}

function addChat(line) {
  const list = $("chat");
  list.append(el("li", { className: line.role, textContent: line.text, title: time(line.at) }));
  while (list.children.length > 30) list.firstChild.remove();
  list.scrollTop = list.scrollHeight;
  $("caption").textContent = line.role === "user" ? `“${line.text}”` : line.text;
}

// --- Tasks --------------------------------------------------------------------

function upsertTask(task) {
  const i = view.tasks.findIndex((t) => t.id === task.id);
  if (i >= 0) view.tasks[i] = task;
  else view.tasks.push(task);
  view.tasks = view.tasks.slice(-8);
  renderTasks();
}

function renderTasks() {
  const running = [...view.tasks].reverse().find((t) => t.status === "running");
  $("working").hidden = !running;
  if (running) {
    $("working-label").textContent = running.label;
    $("working-detail").textContent = running.detail ?? "In progress…";
  }

  const list = $("tasks");
  const recent = view.tasks.filter((t) => t !== running).reverse();
  list.replaceChildren(
    ...(recent.length
      ? recent.map((t) =>
          el("li", {}, [
            el("span", { className: "label", textContent: t.label, title: t.detail ?? t.label }),
            el("span", {
              className: t.status,
              textContent: t.status === "done" ? "Done" : t.status === "failed" ? "Failed" : time(t.startedAt),
            }),
          ]),
        )
      : [el("li", { className: "empty", textContent: "Nothing yet. Ask Jarvis to do something." })]),
  );
}

// --- Feed ---------------------------------------------------------------------

function addFeed(item, prepend = true) {
  const list = $("feed");
  // A newer line about the same thing (one account, say) replaces the old one.
  if (item.key) {
    view.feed = view.feed.filter((f) => f.key !== item.key);
    for (const old of list.querySelectorAll("li[data-key]")) if (old.dataset.key === item.key) old.remove();
  }
  view.feed = prepend ? [item, ...view.feed].slice(0, 20) : view.feed;
  list.querySelector(".empty")?.remove();
  const text = item.link
    ? el("span", {}, [item.text, " · ", el("a", { href: item.link, target: "_blank", rel: "noopener", textContent: "Open" })])
    : el("span", { textContent: item.text });
  const row = el("li", { className: item.kind }, [text, el("time", { textContent: time(item.at) })]);
  if (item.key) row.dataset.key = item.key;
  if (prepend) list.prepend(row);
  else list.append(row);
  while (list.children.length > 20) list.lastChild.remove();
}

// --- Approvals ----------------------------------------------------------------

/** How long Jarvis waits for an answer (matches the brain). */
const APPROVAL_MS = 60_000;

function addApproval(request) {
  if (document.querySelector(`[data-approval="${request.id}"]`)) return;
  const answer = (approved) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "approve", id: request.id, approved }));
  };
  const remaining = Math.max(0, APPROVAL_MS - (Date.now() - Date.parse(request.createdAt)));
  const fill = el("span");
  fill.animate([{ transform: `scaleX(${remaining / APPROVAL_MS})` }, { transform: "scaleX(0)" }], { duration: remaining, fill: "forwards" });
  const card = el("article", { className: "panel approval" }, [
    el("h2", { textContent: "NEEDS YOUR OK" }),
    el("div", { className: "approval-title", textContent: request.title }),
    ...(request.detail ? [el("div", { className: "approval-detail", textContent: request.detail })] : []),
    ...(request.command ? [el("pre", { textContent: request.command })] : []),
    el("div", { className: "countdown" }, [fill]),
    el("div", { className: "approval-actions" }, [
      el("button", { type: "button", className: "approve", textContent: "Approve", onclick: () => answer(true) }),
      el("button", { type: "button", className: "cancel", textContent: "Cancel", onclick: () => answer(false) }),
    ]),
    el("p", { className: "hint", textContent: "Or just say “yes” or “cancel”." }),
  ]);
  card.dataset.approval = request.id;
  $("approvals").append(card);
  renderStateLabel();
  renderNeedsOk();
}

function renderNeedsOk() {
  const count = $("approvals").children.length;
  $("needs-ok").hidden = count === 0;
  $("needs-ok-text").textContent = `${count} needs your OK`;
}

function removeApproval(id) {
  document.querySelector(`[data-approval="${id}"]`)?.remove();
  renderStateLabel();
  renderNeedsOk();
}

// --- PC actions ------------------------------------------------------------------

/** Recent actions that needed approval or were refused, newest first. */
let actions = [];

function upsertAction(entry) {
  if (!entry.decision) return;
  actions = [entry, ...actions.filter((e) => e.id !== entry.id)].sort((a, b) => b.id - a.id).slice(0, 8);
  renderActions();
}

function renderActions() {
  $("actions").replaceChildren(
    ...(actions.length
      ? actions.map((e) => {
          const [label, kind] = outcome(e);
          const hint = [e.command, e.reason && `Refused: ${e.reason}`, e.result].filter(Boolean).join("\n");
          return el("li", { title: hint }, [
            el("span", { className: "what", textContent: e.title ?? e.tool }),
            el("span", { className: `badge ${kind}`, textContent: label }),
            el("time", { textContent: time(e.at) }),
          ]);
        })
      : [el("li", { className: "empty", textContent: "Changes to your PC, and what you decided, show up here." })]),
  );
}

// Each voice is scaled against its own recent peak.
const loudness = { mic: new Loudness(), voice: new Loudness() };

// --- Voice bars ------------------------------------------------------------------

/** A row of bars that scroll the recent loudness past, newest in the middle. */
const wave = {
  bars: Array.from({ length: 13 }, () => $("wave").appendChild(document.createElement("span"))),
  history: new Array(7).fill(0),
  push(value) {
    const v = Math.min(1, Math.max(0, value));
    this.history = [v, ...this.history].slice(0, 7);
    // Mirror the history out from the centre bar.
    this.bars.forEach((bar, i) => {
      const age = Math.abs(i - 6);
      const jitter = 0.75 + 0.25 * Math.sin(i * 2.3 + performance.now() / 90);
      bar.style.transform = `scaleY(${Math.max(0.12, (this.history[age] ?? 0) * jitter)})`;
    });
  },
};

// --- System gauges --------------------------------------------------------------

const CIRCUMFERENCE = 2 * Math.PI * 14;

function gauge(label, percent, hotAt) {
  const svgNs = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("viewBox", "0 0 36 36");
  svg.setAttribute("aria-hidden", "true");
  const track = document.createElementNS(svgNs, "circle");
  const value = document.createElementNS(svgNs, "circle");
  for (const c of [track, value]) {
    c.setAttribute("cx", "18");
    c.setAttribute("cy", "18");
    c.setAttribute("r", "14");
  }
  track.setAttribute("class", "track");
  value.setAttribute("class", "value");
  value.setAttribute("stroke-dasharray", `${(percent / 100) * CIRCUMFERENCE} ${CIRCUMFERENCE}`);
  const text = document.createElementNS(svgNs, "text");
  text.setAttribute("x", "18");
  text.setAttribute("y", "21");
  text.textContent = `${percent}%`;
  svg.append(track, value, text);
  return el("div", { className: `gauge${percent >= hotAt ? " hot" : ""}`, title: `${label}: ${percent}%` }, [
    svg,
    el("span", { textContent: label }),
  ]);
}

function renderStats(stats) {
  if (!stats) return;
  $("gauges").replaceChildren(
    gauge("CPU", stats.cpu, 90),
    gauge("RAM", stats.ram, 90),
    ...stats.disks.map((d) => gauge(`Disk ${d.name}`, d.used, 90)),
  );
}

// --- Connection -----------------------------------------------------------------

function renderLink() {
  const pill = $("link-status");
  pill.classList.remove("online", "partial", "offline");
  document.body.classList.toggle("offline", !view.online);
  core.setOffline(!view.online);
  if (!view.online) {
    pill.classList.add("offline");
    $("link-text").textContent = "Brain offline · reconnecting";
  } else if (!view.coreConnected) {
    pill.classList.add("partial");
    $("link-text").textContent = "Online · voice off (core not running)";
  } else {
    pill.classList.add("online");
    $("link-text").textContent = "Online";
  }
}

let socket = null;
let retry = 1000;

function connect() {
  socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ui`);

  socket.onopen = () => {
    view.online = true;
    retry = 1000;
    renderLink();
  };

  socket.onmessage = (event) => {
    const m = JSON.parse(event.data);
    switch (m.type) {
      case "snapshot":
        view.coreConnected = m.coreConnected;
        view.tasks = m.tasks;
        view.feed = [];
        $("chat").replaceChildren();
        $("feed").replaceChildren(el("li", { className: "empty", textContent: "Reports, documents and alerts appear here." }));
        m.chat.forEach(addChat);
        $("approvals").replaceChildren();
        m.approvals.forEach(addApproval);
        renderNeedsOk();
        renderStateLabel();
        actions = m.activity;
        renderActions();
        [...m.feed].reverse().forEach((item) => addFeed(item));
        renderTasks();
        renderStats(m.stats);
        setState(m.state);
        renderLink();
        break;
      case "state":
        setState(m.state);
        break;
      case "core":
        view.coreConnected = m.connected;
        renderLink();
        break;
      case "chat":
        addChat(m.line);
        break;
      case "task":
        upsertTask(m.task);
        break;
      case "feed":
        addFeed(m.item);
        break;
      case "stats":
        renderStats(m.stats);
        break;
      case "approval":
        addApproval(m.request);
        break;
      case "approval_done":
        removeApproval(m.id);
        break;
      case "activity":
        upsertAction(m.entry);
        break;
      case "level":
        // Her voice while she speaks, yours while she listens.
        {
          const level = Math.max(loudness.mic.level(m.mic), loudness.voice.level(m.voice));
          core.setLevel(level);
          wave.push(level);
        }
        break;
    }
  };

  socket.onclose = () => {
    view.online = false;
    renderLink();
    setTimeout(connect, retry);
    retry = Math.min(retry * 2, 10000);
  };
}

// --- Input ------------------------------------------------------------------------

$("talk-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("talk-input");
  const text = input.value.trim();
  if (!text || socket?.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: "say", text }));
  input.value = "";
});

$("stop").addEventListener("click", () => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "stop" }));
});

function tick() {
  const now = new Date();
  $("clock").textContent = `${now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · ${now
    .toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })
    .toUpperCase()}`;
}

tick();
setInterval(tick, 10_000);
renderLink();
connect();
