// Command Center: mirrors what Jarvis is doing, live, and lets you type or talk to her.

import { Core } from "./core.js";
import { Loudness } from "./loudness.js";

const $ = (id) => document.getElementById(id);

const STATE_LABELS = {
  idle: "STANDING BY",
  listening: "LISTENING",
  thinking: "THINKING",
  speaking: "SPEAKING",
};

const view = { state: "idle", tasks: [], coreConnected: false, online: false };
const core = new Core($("core"));

function time(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** "just now", "12 min ago", "2h ago", "3 days ago". */
function ago(iso) {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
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
  document.body.classList.toggle("awaiting", waiting);
  $("state-label").textContent = waiting ? "AWAITING YOUR OK" : STATE_LABELS[view.state] ?? view.state.toUpperCase();
}

function showLine(line) {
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
  const recent = [...view.tasks].reverse().slice(0, 5);
  $("tasks").replaceChildren(
    ...(recent.length
      ? recent.map((t) => {
          const status = { done: "100%", failed: "Failed", waiting: "Waiting for you", partial: "Partly done" }[t.status] ?? "Working…";
          return el("div", { className: `task-row ${t.status}`, title: t.detail ?? t.label }, [
            el("span", { className: "task-check", textContent: { done: "✓", failed: "!", waiting: "?", partial: "✓" }[t.status] ?? "", ariaHidden: "true" }),
            el("div", { className: "task-main" }, [
              el("div", { className: "task-label" }, [el("span", { textContent: t.label }), el("small", { textContent: status })]),
              el("div", { className: "progress-track" }, [el("i")]),
            ]),
          ]);
        })
      : [el("p", { className: "muted-note", textContent: "Nothing yet. Ask Jarvis to do something." })]),
  );
}

// --- Feed ---------------------------------------------------------------------

const MAX_FEED = 12;

function addFeed(item, prepend = true) {
  const list = $("feed");
  list.querySelector(".empty")?.remove();
  // A newer line about the same thing (one account, say) replaces the old one.
  if (item.key) for (const old of list.querySelectorAll("li[data-key]")) if (old.dataset.key === item.key) old.remove();
  const text = item.link
    ? el("span", {}, [item.text, " · ", el("a", { href: item.link, target: "_blank", rel: "noopener", textContent: "Open" })])
    : el("span", { textContent: item.text });
  const row = el("li", { className: `feed-row ${item.kind}` }, [el("time", { textContent: time(item.at) }), el("i", { className: "feed-icon" }), text]);
  if (item.key) row.dataset.key = item.key;
  if (prepend) list.prepend(row);
  else list.append(row);
  while (list.children.length > MAX_FEED) list.lastChild.remove();
}

function emptyFeed() {
  $("feed").replaceChildren(el("li", { className: "empty", textContent: "Reports, documents and alerts appear here." }));
}

// --- Today: mail --------------------------------------------------------------

function renderMail(mail) {
  const badge = $("mail-badge");
  if (!mail) {
    $("mail-number").textContent = "–";
    $("mail-caption").textContent = "Connect Gmail in Accounts";
    $("mail-count").href = "/accounts.html";
    badge.hidden = true;
    return;
  }
  $("mail-number").textContent = String(mail.unread);
  $("mail-caption").textContent = mail.unread === 1 ? "Unread mail" : "Unread mails";
  $("mail-count").href = "https://mail.google.com/";
  $("mail-count").title = `Unread mail worth a look, last 14 days, ${mail.accounts} account${mail.accounts === 1 ? "" : "s"}`;
  badge.hidden = mail.unread === 0;
  badge.textContent = mail.unread > 99 ? "99+" : String(mail.unread);
}

// --- Today: calendar ----------------------------------------------------------

const MAX_EVENTS = 3;
let agenda = null;

const clock = (iso) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

function renderAgenda(next = agenda) {
  agenda = next;
  const list = $("events");
  if (!agenda) {
    list.replaceChildren(el("p", { className: "muted-note" }, ["Connect Google in ", el("a", { href: "/accounts.html", textContent: "Accounts" }), " to see today's events."]));
    return;
  }
  const now = Date.now();
  const left = agenda.events.filter((e) => Date.parse(e.end) > now);
  if (left.length === 0) {
    list.replaceChildren(el("p", { className: "muted-note", textContent: agenda.events.length ? "Nothing else on today." : "Nothing on your calendar today." }));
    return;
  }
  const rows = left.slice(0, MAX_EVENTS).map((e) => {
    const on = !e.allDay && Date.parse(e.start) <= now;
    const when = e.allDay ? "All day" : on ? `Now, until ${clock(e.end)}` : `${clock(e.start)}–${clock(e.end)}`;
    return el("div", { className: `event-row${on ? " now" : ""}`, title: [e.title, e.location, e.account].filter(Boolean).join(" · ") }, [
      el("i"),
      el("div", {}, [el("span", { textContent: e.location ? `${when} · ${e.location}` : when }), el("strong", { textContent: e.title })]),
    ]);
  });
  if (left.length > MAX_EVENTS) rows.push(el("p", { className: "muted-note", textContent: `+${left.length - MAX_EVENTS} more today` }));
  list.replaceChildren(...rows);
}
// Events start and end while the page sits open.
setInterval(() => renderAgenda(), 60_000);

// --- Last report --------------------------------------------------------------

function renderReport(report) {
  const link = $("report-link");
  if (!report) {
    link.hidden = true;
    $("report").replaceChildren(el("p", { className: "muted-note", textContent: "No research yet. Ask Jarvis to research anything." }));
    return;
  }
  link.hidden = false;
  link.href = `/files/reports/${encodeURIComponent(report.file)}`;
  const when = new Date(report.at);
  const stamp = `${when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}, ${when.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`;
  $("report").replaceChildren(
    el("div", { className: "report-status" }, [
      el("span", { textContent: "✓", ariaHidden: "true" }),
      el("div", {}, [
        el("strong", { textContent: report.title }),
        el("p", { textContent: report.verdict }),
        el("small", { textContent: `Generated ${ago(report.at)} · ${stamp} · ${report.sources} source${report.sources === 1 ? "" : "s"}` }),
      ]),
    ]),
  );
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
  const card = el("section", { className: "approval-card" }, [
    el("header", {}, [el("span", { className: "warning-icon", textContent: "!", ariaHidden: "true" }), el("strong", { textContent: "NEEDS YOUR OK" }), el("span", { className: "hazard-stripes", ariaHidden: "true" })]),
    el("p", { className: "approval-title", textContent: request.title }),
    ...(request.detail ? [el("p", { className: "approval-detail", textContent: request.detail })] : []),
    ...(request.command ? [el("pre", { textContent: request.command })] : []),
    el("div", { className: "countdown" }, [fill]),
    el("div", { className: "approval-actions" }, [
      el("button", { type: "button", className: "approve", textContent: "✓  Approve", onclick: () => answer(true) }),
      el("button", { type: "button", className: "cancel", textContent: "×  Cancel", onclick: () => answer(false) }),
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

// --- Voice wave ------------------------------------------------------------------

// Each voice is scaled against its own recent peak.
const loudness = { mic: new Loudness(), voice: new Loudness() };

/** 31 bars: the newest loudness in the middle, older values spreading outward. */
const wave = {
  bars: Array.from({ length: 31 }, () => $("wave").appendChild(document.createElement("i"))),
  history: new Array(16).fill(0),
  push(value) {
    this.history = [Math.min(1, Math.max(0, value)), ...this.history].slice(0, 16);
    const now = performance.now();
    this.bars.forEach((bar, i) => {
      const age = Math.abs(i - 15);
      const shape = 0.7 + 0.3 * Math.sin(i * 1.9 + now / 110);
      bar.style.transform = `scaleY(${Math.max(0.1, (this.history[age] ?? 0) * shape)})`;
    });
  },
};

// --- System gauges --------------------------------------------------------------

function gauge(label, percent, color) {
  const item = el("div", { className: "gauge-item", title: `${label}: ${percent}%` }, [
    el("div", { className: `gauge ${percent >= 90 ? "hot" : color}` }, [el("div", { className: "gauge-inner", textContent: `${percent}%` })]),
    el("span", { textContent: label }),
  ]);
  // Set after insertion so the ring animates to its value.
  requestAnimationFrame(() => item.firstChild.style.setProperty("--value", `${percent * 3.6}deg`));
  return item;
}

function renderStats(stats) {
  if (!stats) return;
  $("gauges").replaceChildren(
    gauge("CPU", stats.cpu, "cyan"),
    gauge("RAM", stats.ram, "violet"),
    ...stats.disks.map((d) => gauge(`Disk ${d.name}`, d.used, "mint")),
  );
}

// --- Connection -----------------------------------------------------------------

function renderLink() {
  const pill = $("link-status");
  const side = $("sidebar-status");
  pill.classList.remove("partial", "offline");
  side.classList.toggle("offline", !view.online);
  core.setOffline(!view.online);
  $("mic").disabled = !view.online || !view.coreConnected;
  if (!view.online) {
    pill.classList.add("offline");
    $("link-text").textContent = "Brain offline";
    $("sidebar-status-text").textContent = "Offline";
    $("mic").title = "Jarvis's brain isn't running";
  } else if (!view.coreConnected) {
    pill.classList.add("partial");
    $("link-text").textContent = "Online · voice off";
    $("sidebar-status-text").textContent = "Voice off";
    $("mic").title = "Voice is off: start the core to talk";
  } else {
    $("link-text").textContent = "Online";
    $("sidebar-status-text").textContent = "Online";
    $("mic").title = "Start listening";
  }
}

let socket = null;
let retry = 1000;

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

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
        emptyFeed();
        [...m.feed].reverse().forEach((item) => addFeed(item));
        if (m.chat.length) showLine(m.chat.at(-1));
        $("approvals").replaceChildren();
        m.approvals.forEach(addApproval);
        renderNeedsOk();
        renderTasks();
        renderStats(m.stats);
        renderMail(m.mail);
        renderAgenda(m.agenda);
        renderReport(m.report);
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
        showLine(m.line);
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
      case "mail":
        renderMail(m.mail);
        break;
      case "agenda":
        renderAgenda(m.agenda);
        break;
      case "report":
        renderReport(m.report);
        break;
      case "approval":
        addApproval(m.request);
        break;
      case "approval_done":
        removeApproval(m.id);
        break;
      case "level": {
        // Her voice while she speaks, yours while she listens.
        const level = Math.max(loudness.mic.level(m.mic), loudness.voice.level(m.voice));
        core.setLevel(level);
        wave.push(level);
        break;
      }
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
  send({ type: "say", text });
  input.value = "";
});
$("stop").addEventListener("click", () => send({ type: "stop" }));
$("mic").addEventListener("click", () => send({ type: "listen" }));

function tick() {
  const now = new Date();
  $("clock-time").textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  $("clock-date").textContent = now.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}

tick();
setInterval(tick, 10_000);
renderTasks();
renderReport(null);
emptyFeed();
renderLink();
connect();
