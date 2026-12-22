import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  CustomEntry,
  EntryRenderOptions,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text } from "@earendil-works/pi-tui";
import {
  newlyDroppedThinking,
  type ThinkingDropEntryData,
  thinkingDropText,
} from "./thinking-drop.js";

export const THINKING_DROP_CUSTOM_TYPE = "pi-doppelclaude.thinking_dropped";

function assistantMessage(entry: SessionEntry | undefined): AssistantMessage | undefined {
  return entry?.type === "message" && entry.message.role === "assistant"
    ? entry.message
    : undefined;
}

/**
 * What to tell the user about thinking the API dropped from the request behind the assistant
 * message `messageEntryId`, or nothing.
 *
 * pi has its own notice for this diagnostic behind `notices.reasoningDrops`, off by default. Once
 * the user has set it either way pi's answer stands; until then doppelclaude tells them itself.
 */
export function thinkingDropNotice(
  branch: SessionEntry[],
  messageEntryId: string,
  reasoningDrops: boolean | undefined,
): ThinkingDropEntryData | undefined {
  if (reasoningDrops !== undefined) return undefined;
  const index = branch.findIndex((entry) => entry.id === messageEntryId);
  const message = assistantMessage(branch[index]);
  if (!message) return undefined;
  // A compaction changes what the kept thinking was bound to, so what it drops is news.
  const before = branch.slice(0, index);
  const compacted = before.map((entry) => entry.type).lastIndexOf("compaction");
  const earlier = before.slice(compacted + 1).flatMap((entry) => assistantMessage(entry) ?? []);
  return newlyDroppedThinking(message, earlier);
}

export function renderThinkingDropEntry(
  entry: CustomEntry<ThinkingDropEntryData>,
  options: EntryRenderOptions & { outputPad: number },
  theme: Theme,
): Component | undefined {
  if (!entry.data) return undefined;
  const box = new Box(options.outputPad, 1, (text) => theme.bg("customMessageBg", text));
  box.addChild(new Text(theme.fg("warning", `⚠ ${thinkingDropText(entry.data)}`), 0, 0));
  return box;
}
