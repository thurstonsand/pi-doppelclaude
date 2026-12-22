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
 * Claude Code leaves a dropped block out of its later requests, but a rebuild sends it again and
 * the API reports it again, so only a count above every `earlier` reply's is news.
 */
export function newlyDroppedThinking(
  message: AssistantMessage,
  earlier: readonly AssistantMessage[],
): ThinkingDropEntryData | undefined {
  if (message.api !== PROVIDER_API) return undefined;
  const dropped = droppedThinking(message);
  if (!dropped) return undefined;
  const reported = earlier.map((reply) => droppedThinking(reply)?.count ?? 0);
  return dropped.count > Math.max(0, ...reported) ? dropped : undefined;
}

export function thinkingDropText(data: ThinkingDropEntryData): string {
  const blocks =
    data.count === 1 ? "1 earlier thinking block" : `${data.count} earlier thinking blocks`;
  const reasons = data.reasons.length ? ` (${data.reasons.join(", ")})` : "";
  return `Claude's API dropped ${blocks} before this reply${reasons}`;
}
