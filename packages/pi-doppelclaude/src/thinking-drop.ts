import type { BetaInputTransformation } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { AssistantMessage, AssistantMessageDiagnostic } from "@earendil-works/pi-ai";
import { PROVIDER_API } from "./models.js";

// The diagnostic pi's own Anthropic adapter writes, so pi's session view and its own notice read
// ours the same way.
const DIAGNOSTIC_TYPE = "anthropic_input_transformations";

export interface ThinkingDropEntryData {
  count: number;
  /** The API's reasons, verbatim; empty when it stated none. */
  reasons: string[];
}

export function inputTransformationsDiagnostic(
  transformations: BetaInputTransformation[],
): AssistantMessageDiagnostic {
  return {
    type: DIAGNOSTIC_TYPE,
    timestamp: Date.now(),
    details: {
      transformations: transformations.map(({ type, path, reason }) => ({ type, path, reason })),
    },
  };
}

function droppedThinking(message: AssistantMessage): ThinkingDropEntryData | undefined {
  const diagnostic = message.diagnostics?.find((d) => d.type === DIAGNOSTIC_TYPE);
  // Session data: details are untyped JSON written by an earlier run.
  const transformations = diagnostic?.details?.transformations;
  if (!Array.isArray(transformations)) return undefined;
  const dropped = transformations.filter(
    (t) =>
      typeof t === "object" && t !== null && !Array.isArray(t) && t.type === "thinking_dropped",
  ) as Array<{ reason?: unknown }>;
  if (!dropped.length) return undefined;
  const reasons = new Set<string>();
  for (const { reason } of dropped) if (typeof reason === "string") reasons.add(reason);
  return { count: dropped.length, reasons: [...reasons] };
}

/**
 * Thinking the API dropped from the request behind `message` that the user has not been told of.
 * The API reports a dropped block again on every later request that replays it, so only a count
 * above the reply before it, `previous`, is news.
 */
export function newlyDroppedThinking(
  message: AssistantMessage,
  previous: AssistantMessage | undefined,
): ThinkingDropEntryData | undefined {
  if (message.api !== PROVIDER_API) return undefined;
  const dropped = droppedThinking(message);
  const reported = previous && droppedThinking(previous);
  return dropped && dropped.count > (reported?.count ?? 0) ? dropped : undefined;
}

export function thinkingDropText(data: ThinkingDropEntryData): string {
  const blocks =
    data.count === 1 ? "1 earlier thinking block" : `${data.count} earlier thinking blocks`;
  const reasons = data.reasons.length ? ` (${data.reasons.join(", ")})` : "";
  return `Claude's API dropped ${blocks} before this reply${reasons}`;
}
