// Accounts page: one-time Google setup, then connect, rename and disconnect.

const $ = (id) => document.getElementById(id);
let socket = null;
let status = null;
let forceSetup = false;

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const child of [].concat(children)) node.append(child);
  return node;
}

function notice(text, ok = true) {
  const n = $("notice");
  n.textContent = text;
  n.classList.toggle("error", !ok);
  n.hidden = !text;
}

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  else notice("Jarvis's brain isn't running, so this can't be saved right now.", false);
}

function render() {
  if (!status) return;
  const showSetup = !status.configured || forceSetup;
  $("setup").hidden = !showSetup;
  $("connected").hidden = !status.configured;
  $("show-setup").hidden = showSetup;

  const list = $("account-list");
  if (status.accounts.length === 0) {
    list.replaceChildren(el("li", { className: "empty", textContent: "No accounts connected yet." }));
    return;
  }
  list.replaceChildren(
    ...status.accounts.map((a) => {
      const label = el("input", { className: "label", value: a.label, title: "Click to rename", ariaLabel: `Name for ${a.email}` });
      const commit = () => {
        if (label.value.trim() && label.value.trim() !== a.label) send({ type: "google_rename", email: a.email, label: label.value });
        else label.value = a.label;
      };
      label.addEventListener("keydown", (e) => {
        if (e.key === "Enter") label.blur();
        if (e.key === "Escape") {
          label.value = a.label;
          label.blur();
        }
      });
      label.addEventListener("blur", commit);

      // Two clicks to disconnect, so a stray click can't do it.
      const disconnect = el("button", { type: "button", className: "small danger", textContent: "Disconnect" });
      disconnect.addEventListener("click", () => {
        if (!disconnect.classList.contains("armed")) {
          disconnect.classList.add("armed");
          disconnect.textContent = "Click again to disconnect";
          setTimeout(() => {
            disconnect.classList.remove("armed");
            disconnect.textContent = "Disconnect";
          }, 4000);
          return;
        }
        send({ type: "google_disconnect", email: a.email });
      });

      const actions = [disconnect];
      if (!a.healthy) {
        actions.unshift(el("a", { className: "small", href: "/oauth/google/start", target: "_blank", rel: "noopener", textContent: "Reconnect" }));
      }
      const parts = [a.mail && "Mail", a.calendar && "Calendar"].filter(Boolean).join(" · ") || "No access granted";
      return el("li", { className: `account${a.healthy ? "" : " broken"}` }, [
        el("span", { className: "dot", ariaHidden: "true" }),
        el("div", { className: "who" }, [
          label,
          el("span", { className: "email", textContent: a.email }),
          el("span", { className: "state", textContent: a.healthy ? parts : "Google stopped accepting the key. Reconnect it." }),
        ]),
        el("div", { className: "actions" }, actions),
      ]);
    }),
  );
}

async function upload(file) {
  if (!file) return;
  if (file.size > 20_000) return notice("That file is too big to be the Google client file.", false);
  send({ type: "google_client", text: await file.text() });
}

function connect() {
  socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ui`);
  socket.onmessage = (event) => {
    const m = JSON.parse(event.data);
    if (m.type === "snapshot") status = m.google;
    else if (m.type === "google") status = m.status;
    else if (m.type === "google_result") {
      notice(m.message, m.ok);
      if (m.ok) forceSetup = false;
    } else return;
    render();
  };
  socket.onclose = () => setTimeout(connect, 3000);
}

$("client-file").addEventListener("change", (e) => void upload(e.target.files[0]));
const drop = $("drop");
drop.addEventListener("dragover", (e) => {
  e.preventDefault();
  drop.classList.add("over");
});
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  drop.classList.remove("over");
  void upload(e.dataTransfer.files[0]);
});
$("show-setup").addEventListener("click", () => {
  forceSetup = true;
  render();
});

connect();
