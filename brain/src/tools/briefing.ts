import type { Tool, ToolContext } from "./registry.ts";

/** Runs another registered tool with the same context, so its ids and notes carry over. */
export type RunTool = (name: string, args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;

/** From this hour the briefing also covers tomorrow. */
const EVENING_HOUR = 17;

/** "morning", "afternoon" or "evening", so the greeting fits. */
export function partOfDay(date: Date): string {
  const hour = date.getHours();
  return hour < 12 ? "morning" : hour < EVENING_HOUR ? "afternoon" : "evening";
}

/**
 * check_email leads with totals ("92 unread emails worth a look…"); read out in
 * a briefing they sound like 92 important emails, so keep only the account name.
 */
export function withoutTotals(mail: string): string {
  return mail.replace(/^(.+?): \d+ unread emails? worth a look from the last \d+ days[^\n]*?unread in the inbox overall\./gm, "$1:");
}

export function briefingTools(run: RunTool, now: () => Date = () => new Date()): Tool[] {
  return [
    {
      name: "daily_briefing",
      ack: ["One moment, putting your day together.", "Let me pull your day together, {title}."],
      description:
        "The user's day at a glance: today's calendar, email worth a look and the weather, in one call. Use for \"good morning\", \"brief me\", \"what's my day like\" or when they accept the offer of a rundown.",
      parameters: { type: "object", properties: {} },
      async run(_args, ctx) {
        const evening = now().getHours() >= EVENING_HOUR;
        const part = (name: string, args: Record<string, unknown>) =>
          run(name, args, ctx).catch((err: unknown) => `Couldn't check: ${(err as Error).message}`);
        const [calendar, mail, weather] = await Promise.all([
          part("check_calendar", { days: evening ? 2 : 1 }),
          part("check_email", {}),
          part("weather", { days: evening ? 2 : 1 }).then((text) =>
            // Without a saved city the weather tool asks for one; that mustn't replace the briefing.
            text.startsWith("No location given")
              ? "No home city is saved. Give the rest of the briefing first, then at the very end ask which city they live in so the weather can be included next time."
              : text,
          ),
        ]);
        return [
          `It is ${partOfDay(now())}.`,
          `CALENDAR${evening ? " (today and tomorrow)" : ""}:\n${calendar}`,
          `EMAIL (newest unread, routine mail included; judge which matter):\n${withoutTotals(mail)}`,
          `WEATHER:\n${weather}`,
        ].join("\n\n");
      },
    },
  ];
}
