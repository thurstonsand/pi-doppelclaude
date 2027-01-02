// The environment every Claude Code subprocess is spawned with.

const BRIDGE_CLIENT_APP = "pi-doppelclaude/0.6.2";

// API betas Claude Code does not request but the bridge needs. Each is inert on models
// where it has gone GA, so entries can stay until the SDK sends them itself.
const BRIDGE_BETAS = [
  // Without it the API buffers tool-input JSON and releases it in one burst: a write or
  // bash call sits frozen for seconds, then fills instantly.
  "fine-grained-tool-streaming-2025-05-14",
];

/** Appended to the caller's list, deduped, so a user-set ANTHROPIC_BETAS survives. */
function anthropicBetas(): string {
  const betas = new Set(
    (process.env.ANTHROPIC_BETAS ?? "")
      .split(",")
      .map((beta) => beta.trim())
      .filter(Boolean),
  );
  for (const beta of BRIDGE_BETAS) betas.add(beta);
  return [...betas].join(",");
}

export function sdkChildEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ANTHROPIC_BETAS: anthropicBetas(),
    CLAUDE_AGENT_SDK_CLIENT_APP: BRIDGE_CLIENT_APP,
    // Pi owns the conversation record; a bridge subprocess writing CC auto-memory
    // into ~/.claude from pi turns is state leaking outside that ownership.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    // Also implies DISABLE_TELEMETRY and DISABLE_ERROR_REPORTING.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    // Keep cached rollouts (including message threads) without fetching flags or sending telemetry.
    CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF: "1",
    // The caller owns its tools; deferring them behind a search tool hides them from the model.
    ENABLE_TOOL_SEARCH: "false",
    // Claude Code cuts MCP tool descriptions at 4096 characters; the caller's tools are its own,
    // so they reach the model whole.
    CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "1000000",
    // Claude Code cuts the text of a tool result that also holds an image at 25,000 tokens. Results
    // of text alone are governed by each tool's `anthropic/maxResultSizeChars`.
    MAX_MCP_OUTPUT_TOKENS: "1000000",
    // The caller owns context, and the countdown it appends to tool results moves every turn.
    CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off",
    // The caller owns the conversation; Claude Code telling the model the user has not heard from
    // it in a while is a nudge the caller never asked for.
    CLAUDE_CODE_SILENT_TURN_REMINDER: "0",
    // The caller owns context management; Claude Code compacting on its own would desync it.
    DISABLE_AUTO_COMPACT: "1",
  };
}
