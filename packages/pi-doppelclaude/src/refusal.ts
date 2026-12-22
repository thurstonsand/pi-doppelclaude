import type { CustomEntry, EntryRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text } from "@earendil-works/pi-tui";
import { type RefusalEntryData, refusalHeadline } from "doppelclaude/refusal-data";

export function renderRefusalEntry(
  entry: CustomEntry<RefusalEntryData>,
  options: EntryRenderOptions & { outputPad: number },
  theme: Theme,
): Component | undefined {
  const data = entry.data;
  if (!data) return undefined;

  const box = new Box(options.outputPad, 1, (text) => theme.bg("customMessageBg", text));
  const line = (text: string) => box.addChild(new Text(text, 0, 0));

  if (!options.expanded) {
    const key = options.keyText("app.tools.expand");
    line(
      key
        ? theme.fg("warning", `⚠ ${refusalHeadline(data)} (`) +
            theme.fg("dim", key) +
            theme.fg("warning", " to expand)")
        : theme.fg("warning", `⚠ ${refusalHeadline(data)} (expand key unbound)`),
    );
    return box;
  }

  line(theme.fg("warning", `⚠ ${refusalHeadline(data)}`));
  if (data.explanation) line(theme.fg("customMessageText", data.explanation));
  // Claude Code's own banner, kept verbatim but subordinated: it names models by display
  // name and offers Claude Code slash commands that do not exist here.
  if (data.claudeMessage) line(theme.fg("dim", data.claudeMessage));
  if (data.requestId) line(theme.fg("dim", `request ${data.requestId}`));
  return box;
}
