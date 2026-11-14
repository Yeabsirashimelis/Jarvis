import type { Tool } from "./registry.ts";
import { powershell } from "./windows.ts";

/** Windows virtual-key codes for the media keys on a keyboard. */
export const MEDIA_KEYS = {
  play_pause: 0xb3,
  next: 0xb0,
  previous: 0xb1,
  volume_up: 0xaf,
  volume_down: 0xae,
  mute: 0xad,
} as const;

export type MediaAction = keyof typeof MEDIA_KEYS;

/** Each volume key press moves the system volume by about 2%. */
const PERCENT_PER_PRESS = 2;

export function mediaScript(action: MediaAction, presses: number): string {
  const key = MEDIA_KEYS[action];
  return `$shell = New-Object -ComObject WScript.Shell; 1..${presses} | ForEach-Object { $shell.SendKeys([char]${key}) }`;
}

export function mediaTools(): Tool[] {
  const media: Tool = {
    name: "media_control",
    description:
      "Control whatever media is playing, like pressing the keyboard's media keys: play_pause, next, previous, volume_up, " +
      "volume_down, mute. For volume, optionally say by how many percent (default 10).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: Object.keys(MEDIA_KEYS) },
        percent: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["action"],
    },
    async run(args, ctx) {
      const action = String(args.action) as MediaAction;
      if (!(action in MEDIA_KEYS)) return `Error: unknown action ${action}.`;

      const isVolume = action === "volume_up" || action === "volume_down";
      const percent = Math.min(100, Math.max(1, Number(args.percent) || 10));
      const presses = isVolume ? Math.ceil(percent / PERCENT_PER_PRESS) : 1;
      await powershell(mediaScript(action, presses), ctx.signal);
      return isVolume ? `Done: ${action.replace("_", " ")} by about ${presses * PERCENT_PER_PRESS}%.` : `Done: ${action.replace("_", " ")}.`;
    },
  };
  return [media];
}
