import { escapeHtml, HtmlPage, Redirect, type Api } from "../web/http.ts";
import type { GoogleAccounts } from "./accounts.ts";

export const START_PATH = "/oauth/google/start";
export const CALLBACK_PATH = "/oauth/google/callback";

/** A small page in the Command Center's style for the end of a sign-in. */
function page(title: string, body: string, ok: boolean): HtmlPage {
  return new HtmlPage(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Jarvis · ${escapeHtml(title)}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#08070a;color:#f4ece2;font:16px/1.55 Inter,system-ui,sans-serif;padding:24px;box-sizing:border-box}
main{max-width:520px;padding:28px 32px;border:1px solid ${ok ? "rgba(255,178,85,.45)" : "rgba(255,107,61,.6)"};border-radius:14px;background:rgba(22,16,9,.8)}
h1{margin:0 0 10px;font:600 13px Orbitron,system-ui,sans-serif;letter-spacing:.24em;color:${ok ? "#ffb255" : "#ffb79e"}}
p{margin:8px 0}a{color:#ffb255}
</style></head><body><main><h1>${escapeHtml(title.toUpperCase())}</h1>${body}</main></body></html>`,
    ok ? 200 : 400,
  );
}

/** The two addresses Google sign-in goes through. */
export function googleRoutes(google: GoogleAccounts, onConnected: (email: string, label: string, isNew: boolean) => void): Api {
  return {
    [START_PATH]: () => {
      try {
        return new Redirect(google.startSignIn());
      } catch (err) {
        return page("Google isn't set up yet", `<p>${escapeHtml((err as Error).message)}</p><p><a href="/accounts.html">Open Accounts</a></p>`, false);
      }
    },
    [CALLBACK_PATH]: async (query) => {
      const error = query.get("error");
      if (error) {
        const why = error === "access_denied" ? "You didn't allow access, so nothing was connected." : `Google said: ${error}.`;
        return page("Not connected", `<p>${escapeHtml(why)}</p><p><a href="${START_PATH}">Try again</a> · <a href="/accounts.html">Accounts</a></p>`, false);
      }
      try {
        const { email, isNew } = await google.finishSignIn(query.get("code") ?? "", query.get("state") ?? "");
        const label = google.resolve(email)[0]?.label ?? "";
        onConnected(email, label, isNew);
        return page(
          "Connected",
          `<p><strong>${escapeHtml(email)}</strong> is connected as “${escapeHtml(label)}”.</p>
<p>You can rename it in <a href="/accounts.html">Accounts</a>, or just close this tab.</p>`,
          true,
        );
      } catch (err) {
        return page("Not connected", `<p>${escapeHtml((err as Error).message)}</p><p><a href="${START_PATH}">Try again</a></p>`, false);
      }
    },
  };
}
