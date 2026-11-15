import type { GoogleAccounts } from "../google/accounts.ts";
import { START_PATH } from "../google/pages.ts";
import type { Tool } from "./registry.ts";
import { shellOpen } from "./windows.ts";

/** Connecting and listing Google accounts; mail and calendar tools build on these. */
export function googleTools(google: GoogleAccounts, baseUrl: string, open: (url: string) => Promise<void> = shellOpen): Tool[] {
  return [
    {
      name: "connect_google_account",
      description: "Opens Google sign-in in the browser so the user can connect (or reconnect) a Gmail and Calendar account.",
      parameters: { type: "object", properties: {} },
      async run() {
        if (!google.status().configured) {
          await open(`${baseUrl}/accounts.html`);
          return "Google isn't set up yet. I opened the Accounts page in the Command Center, which walks the user through the one-time setup.";
        }
        await open(`${baseUrl}${START_PATH}`);
        return "Opened Google sign-in in the browser. The user picks the account there and allows access; it then shows up under Accounts.";
      },
    },
    {
      name: "google_accounts",
      description: "Lists the user's connected Google accounts and what they're called.",
      parameters: { type: "object", properties: {} },
      async run() {
        const { configured, accounts } = google.status();
        if (!configured) return "Google isn't set up yet.";
        if (accounts.length === 0) return "No Google accounts are connected yet.";
        return accounts
          .map((a) => `${a.label}: ${a.email}${a.healthy ? "" : " (needs reconnecting)"}`)
          .join("\n");
      },
    },
  ];
}
