import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { CoreServer } from "./server.ts";
import { googleRoutes } from "./google/pages.ts";
import { BriefingOffer, offerText } from "./briefing-offer.ts";
import { CALENDAR_TOOLS, reminderText } from "./tools/calendar.ts";
import { newestReport, watchCalendar, watchMail, type AgendaItem } from "./web/panels.ts";
import { rerenderReports } from "./research/report.ts";
import { createAssistant, createGoogle } from "./setup.ts";
import { parseClientFile } from "./google/oauth.ts";
import { createHttpServer } from "./web/http.ts";
import { Presence } from "./web/presence.ts";
import { watchStats } from "./web/stats.ts";
import { UiHub } from "./web/ui-hub.ts";

const UI_DIR = fileURLToPath(new URL("../../ui", import.meta.url));
const MOUNTS = { reports: "/files/reports", documents: "/files/documents" };

const config = loadConfig();
const core = new CoreServer();
const hub = new UiHub();
const presence = new Presence(hub, MOUNTS);

const google = createGoogle(config);
hub.setGoogle(google.status());
google.on("changed", (status) => hub.setGoogle(status));

// Once a day, after the user's first conversation, Jarvis offers a rundown of the day.
const briefing = new BriefingOffer(config.dataDir);
let heardUser = false;
const offerBriefing = (triesLeft = 30) => {
  if (!briefing.due()) return;
  if (hub.state.coreConnected && hub.state.state === "idle" && assistant.announce(offerText(config.userTitle), ["daily_briefing"])) {
    briefing.done();
    return;
  }
  // Still speaking or busy: try again shortly.
  if (triesLeft > 0) setTimeout(() => offerBriefing(triesLeft - 1), 1000).unref();
};

const assistant = await createAssistant(config, {
  send: (message) => {
    core.send(message);
    presence.sent(message);
    // Not after a question of hers: that answer comes first.
    if (message.type === "reply_end" && heardUser && !message.listen) {
      heardUser = false;
      if (briefing.due()) setTimeout(() => offerBriefing(), 1500).unref();
    }
  },
  onTool: (call) => {
    if (call.name === "daily_briefing") briefing.done();
    const done = presence.toolStarted(call);
    if (!CALENDAR_TOOLS.includes(call.name)) return done;
    // Show a change on the TODAY panel straight away.
    return (result: string, outcome?: "waiting" | "partial") => {
      done?.(result, outcome);
      agenda.refresh();
    };
  },
  onArtifact: (artifact) => {
    presence.artifact(artifact);
    if (artifact.kind === "report") showReport();
  },
  currentTurn: () => core.currentTurn,
}, google);
assistant.approvals.on("requested", (request) => presence.approvalRequested(request));
assistant.approvals.on("resolved", (id, approved) => presence.approvalResolved(id, approved));
assistant.approvals.on("blocked", (title, reason) => presence.blocked(title, reason));
const activity = assistant.activity!;
hub.setActivity(activity.list({ limit: 8, decidedOnly: true }));
activity.on("changed", (entry) => hub.activityChanged(entry));

core.on("connected", () => {
  console.log("core connected");
  presence.coreConnected(true);
});
core.on("disconnected", () => {
  console.log("core disconnected");
  presence.coreConnected(false);
  assistant.interrupt();
});
core.on("listening", () => presence.listening());
core.on("cancelled", () => presence.cancelled());
core.on("level", (mic, voice) => hub.level(mic, voice));
core.on("interrupt", () => assistant.bargeIn());
core.on("utterance", (turn, pcm) => {
  heardUser = true;
  void assistant.handleUtterance(turn, pcm);
});

// Typed requests from the Command Center are answered (and spoken) like speech.
hub.on("say", (text) => {
  heardUser = true;
  presence.thinking(text);
  void assistant.handleText(core.currentTurn, text);
});
hub.on("stop", () => assistant.interrupt());
hub.on("listen", () => core.send({ type: "listen" }));
const stopMail = watchMail(google, (mail) => hub.setMail(mail));
const agenda = watchCalendar(google, (today) => hub.setAgenda(today), (event, minutes) => {
  // Only when Jarvis is free: not mid-conversation, not while the user is talking.
  if (!hub.state.coreConnected || hub.state.state !== "idle") return false;
  return assistant.announce(reminderText(event, minutes, config.userTitle), CALENDAR_TOOLS);
});
const showReport = () => void newestReport(config.reportsDir).then((report) => hub.setReport(report));
showReport();
// Older reports get the current page design too.
void rerenderReports(config.reportsDir).then((n) => n && console.log(`reports: ${n} re-rendered`));
hub.on("approve", (id, approved) => assistant.approvals.resolve(id, approved));
hub.on("googleClient", (text, reply) => {
  try {
    google.setClient(parseClientFile(text));
    reply(true, "Saved. Now connect an account.");
  } catch (err) {
    reply(false, (err as Error).message);
  }
});
hub.on("googleRename", (email, label, reply) => {
  try {
    google.rename(email, label);
    reply(true, `Renamed to "${label.trim()}".`);
  } catch (err) {
    reply(false, (err as Error).message);
  }
});
hub.on("googleDisconnect", (email, reply) => {
  google.disconnect(email).then(
    () => {
      hub.feed(`Google account disconnected: ${email}`, "info", undefined, `google:${email.toLowerCase()}`);
      reply(true, `Disconnected ${email}.`);
    },
    (err: Error) => reply(false, err.message),
  );
});
const stopStats = watchStats((stats) => hub.setStats(stats));

// One port serves the Command Center, its files, and both live connections:
// the Rust core on "/" and Command Center pages on "/ui".
const http = createHttpServer(
  { "/": UI_DIR, [MOUNTS.reports]: config.reportsDir, [MOUNTS.documents]: config.documentsDir },
  {
    "/api/activity": (q) =>
      activity.list({
        limit: Number(q.get("limit")) || 50,
        before: Number(q.get("before")) || undefined,
        decidedOnly: q.get("decided") === "1",
      }),
    ...googleRoutes(google, (email, label, isNew) => {
      console.log(`google account ${isNew ? "connected" : "reconnected"}: ${email} (${label})`);
      hub.feed(`Google account ${isNew ? "connected" : "reconnected"}: ${email} as “${label}”`, "done", undefined, `google:${email.toLowerCase()}`);
    }),
  },
);
http.on("upgrade", (req, socket, head) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  const wss = path === "/ui" ? hub.wss : core.wss;
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});
http.listen(config.port, config.host, () => {
  console.log(`jarvis brain on http://${config.host}:${config.port} (model ${config.chatModel})`);
  console.log(`command center: http://localhost:${config.port}`);
});

const shutdown = () => {
  stopStats();
  stopMail();
  agenda.stop();
  hub.close();
  http.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
