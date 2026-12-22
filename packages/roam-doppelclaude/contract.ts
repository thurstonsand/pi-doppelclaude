import { obj } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { doppelclaudePlugin } from "./plugin.ts";

/** Claude Code's models as a Pi Roam model provider. Claude Code signs itself in, so Pi seeds the
 *  one there is and nobody makes another. */
export const ClaudeModels = doppelclaudePlugin.thing("models", {
  implements: ModelProvider,
  version: 1,
  ticks: {},
  seed: { name: "Claude Code", input: {} },
  input: obj({}),
});

/** What the bridge has to say in a transcript, already in words: Claude refused a request, its API
 *  dropped earlier thinking, the login is about to expire. The model never sees it. */
export const NoticeEntry = doppelclaudePlugin.entry<{
  level: "info" | "warning" | "error";
  text: string;
  details: string[];
}>("notice");
