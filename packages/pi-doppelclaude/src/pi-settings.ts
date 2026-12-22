import { join } from "node:path";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { type BridgeSettings, parseBridgeFileSettings, resolveBridgeSettings } from "./settings.js";

interface LoadSettingsOptions {
  agentDir?: string;
  env?: NodeJS.ProcessEnv;
}

/** The `doppelclaude` block of pi's global settings. */
export function loadBridgeSettings(cwd: string, options: LoadSettingsOptions = {}): BridgeSettings {
  const agentDir = options.agentDir ?? getAgentDir();
  const globalSettingsPath = join(agentDir, "settings.json");
  const manager = SettingsManager.create(cwd, agentDir);
  const loadError = manager.drainErrors().find((error) => error.scope === "global");
  if (loadError) {
    throw new Error(
      `doppelclaude: failed to load global Pi settings from ${globalSettingsPath}: ${loadError.error.message}`,
      { cause: loadError.error },
    );
  }

  const { doppelclaude } = manager.getGlobalSettings() as { doppelclaude?: unknown };
  const settings = parseBridgeFileSettings(doppelclaude, globalSettingsPath);
  const systemPromptMode = settings.provider?.systemPromptMode ?? "pi";
  // pi's own prompt carries the wording Anthropic refuses, so every mode that sends it needs these.
  if (systemPromptMode !== "claude-code" && !settings.provider?.systemPromptReplacements) {
    throw new Error(
      `doppelclaude: doppelclaude.provider.systemPromptMode="${systemPromptMode}" requires doppelclaude.provider.systemPromptReplacements with identity, toolNameNote, and documentation`,
    );
  }
  return resolveBridgeSettings(
    settings,
    options.env ?? process.env,
    join(agentDir, "doppelclaude.log"),
  );
}
