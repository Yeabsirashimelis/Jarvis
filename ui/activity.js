// Activity log page: the full history from /api/activity, kept live over the
// same connection the Command Center uses.

import { outcome } from "./outcome.js";

const $ = (id) => document.getElementById(id);
const PAGE = 50;

const state = { filter: "all", entries: new Map(), oldest: null, exhausted: false };

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const child of [].concat(children)) node.append(child);
  return node;
}

function when(iso) {
  return new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function seconds(entry) {
  if (!entry.finishedAt) return null;
  const s = (Date.parse(entry.finishedAt) - Date.parse(entry.at)) / 1000;
  return s < 1 ? "under a second" : `${s.toFixed(s < 10 ? 1 : 0)} s`;
}

/** The tool's arguments as one readable line, for actions without a title. */
function argsLine(entry) {
  try {
    const args = JSON.parse(entry.args || "{}");
    return Object.entries(args)
      .filter(([, v]) => v !== "" && v !== null)
      .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(" · ");
  } catch {
    return entry.args;
  }
}

function render(entry) {
  const [label, kind] = outcome(entry);
  const took = seconds(entry);
  const children = [
    el("div", { className: "what", textContent: entry.title ?? sentenceCase(entry.tool.replaceAll("_", " ")) }),
    el("span", { className: `badge ${kind}`, textContent: label }),
    el("div", { className: "meta" }, [
      el("time", { dateTime: entry.at, textContent: when(entry.at) }),
      el("span", { textContent: entry.tool }),
      ...(took ? [el("span", { textContent: `took ${took}` })] : []),
    ]),
  ];
  if (entry.request) children.push(el("div", { className: "asked", textContent: `You: “${entry.request}”` }));
  if (entry.command) children.push(el("pre", { textContent: entry.command }));
  else if (!entry.title && argsLine(entry)) children.push(el("pre", { textContent: argsLine(entry) }));
  if (entry.paths?.length) children.push(el("pre", { textContent: entry.paths.join("\n") }));
  if (entry.reason) children.push(el("div", { className: "reason", textContent: `Refused for safety: ${entry.reason}.` }));
  if (entry.result) {
    children.push(el("details", {}, [el("summary", { textContent: "Result" }), el("p", { textContent: entry.result })]));
  }
  const li = el("li", { className: `entry${entry.decision ? " decided" : ""}${entry.decision === "blocked" ? " blocked" : ""}` }, children);
  li.dataset.id = entry.id;
  return li;
}

function sentenceCase(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function visible(entry) {
  return state.filter === "all" || entry.decision !== null;
}

function draw() {
  const list = [...state.entries.values()].filter(visible).sort((a, b) => b.id - a.id);
  $("entries").replaceChildren(...list.map(render));
  $("empty").hidden = list.length > 0;
  $("more").hidden = state.exhausted;
}

async function loadMore() {
  const params = new URLSearchParams({ limit: String(PAGE) });
  if (state.oldest) params.set("before", String(state.oldest));
  if (state.filter === "decided") params.set("decided", "1");
  const res = await fetch(`/api/activity?${params}`);
  const page = await res.json();
  for (const entry of page) state.entries.set(entry.id, entry);
  if (page.length) state.oldest = page.at(-1).id;
  state.exhausted = page.length < PAGE;
  draw();
}

function setFilter(filter) {
  state.filter = filter;
  state.entries.clear();
  state.oldest = null;
  state.exhausted = false;
  for (const button of document.querySelectorAll("[data-filter]")) {
    button.setAttribute("aria-pressed", String(button.dataset.filter === filter));
  }
  void loadMore();
}

function connect() {
  const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ui`);
  socket.onmessage = (event) => {
    const m = JSON.parse(event.data);
    if (m.type !== "activity") return;
    state.entries.set(m.entry.id, m.entry);
    draw();
  };
  socket.onclose = () => setTimeout(connect, 3000);
}

for (const button of document.querySelectorAll("[data-filter]")) {
  button.addEventListener("click", () => setFilter(button.dataset.filter));
}
$("more").addEventListener("click", () => void loadMore());

void loadMore();
connect();
